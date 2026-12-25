import type { PlaybackClock } from "./clock";
import type { VideoPlayer } from "./player";
import { frameLookupMs } from "../lib/frames";

/** Let each decode finish instead of starving it with repeated currentTime writes. */
export class PlaybackSeeker {
   private requested: number | null = null;
   private requestedDirection: -1 | 0 | 1 | undefined;
   private video: VideoPlayer | null = null;
   private scheduled = 0;
   private frameDeadline: ReturnType<typeof setTimeout> | undefined;
   private revision = 0;
   private attempt = 0;
   private lookupDeadline: ReturnType<typeof setTimeout> | undefined;
   /** A seek that went by time. The frame it shows becomes the playhead's, so an edit made there uses what is on screen. */
   private byTime: number | null = null;
   private resolving = false;
   private resolveTime: ((time: number, direction?: -1 | 0 | 1) => Promise<number>) | null = null;
   private waitingForFrame = false;
   private waitingListeners = new Set<() => void>();
   private progressCount = 0;
   private progressListeners = new Set<() => void>();
   getWaiting = (): boolean => this.waitingForFrame;
   subscribeWaiting = (listener: () => void): (() => void) => {
      this.waitingListeners.add(listener);
      return () => this.waitingListeners.delete(listener);
   };
   getProgress = (): number => this.progressCount;
   subscribeProgress = (listener: () => void): (() => void) => {
      this.progressListeners.add(listener);
      return () => this.progressListeners.delete(listener);
   };
   /** Counts frames produced, so a wait indicator can tell a stall from continuous skimming. */
   private bumpProgress(): void {
      this.progressCount++;
      this.progressListeners.forEach((listener) => listener());
   }
   private setWaiting(waiting: boolean): void {
      if (this.waitingForFrame === waiting) return;
      this.waitingForFrame = waiting;
      this.waitingListeners.forEach((listener) => listener());
   }
   private finishIfReady(): void {
      if (this.requested === null && !this.resolving && !this.video?.seeking) this.setWaiting(false);
   }
   configure(resolveTime: ((time: number, direction?: -1 | 0 | 1) => Promise<number>) | null): void {
      if (this.scheduled) cancelAnimationFrame(this.scheduled);
      clearTimeout(this.frameDeadline);
      this.scheduled = 0;
      this.clock.clearFrames();
      this.revision++;
      this.stopResolving();
      this.requested = null;
      this.resolveTime = resolveTime;
      this.setWaiting(false);
   }
   private stopResolving(): void {
      this.attempt++;
      this.resolving = false;
      this.byTime = null;
      clearTimeout(this.lookupDeadline);
   }
   private readonly clock: PlaybackClock;
   private readonly onPause: () => void;
   private readonly playRequested: () => boolean;
   constructor(clock: PlaybackClock, onPause: () => void = () => {}, playRequested: () => boolean = () => false) {
      this.clock = clock;
      this.onPause = onPause;
      this.playRequested = playRequested;
   }
   get pending(): boolean {
      return this.requested !== null || this.scheduled !== 0 || this.resolving;
   }
   captureTime(): Promise<number> {
      if (!this.pending && !this.video?.seeking) return Promise.resolve(this.clock.currentFrame(this.video, false));
      const time = this.clock.get();
      return this.resolveTime ? this.resolveTime(time, this.requestedDirection) : Promise.resolve(time);
   }
   attach(video: VideoPlayer): () => void {
      this.video = video;
      const complete = () => {
         if (this.byTime !== null) this.clock.resolveFrame(this.byTime, video.frameTime);
         this.byTime = null;
         this.bumpProgress();
         cancelAnimationFrame(this.scheduled);
         clearTimeout(this.frameDeadline);
         const advance = () => {
            cancelAnimationFrame(this.scheduled);
            clearTimeout(this.frameDeadline);
            this.scheduled = 0;
            this.flush();
            this.finishIfReady();
         };
         this.scheduled = requestAnimationFrame(advance);
         // A hidden or temporarily occluded window can stop delivering animation
         // frames. Optional painting must not hold a completed seek or waveform idle.
         this.frameDeadline = setTimeout(advance, 50);
         this.finishIfReady();
      };
      const ready = () => this.flush();
      video.addEventListener("seeked", complete);
      video.addEventListener("loadedmetadata", ready);
      video.addEventListener("loadeddata", ready);
      return () => {
         video.removeEventListener("seeked", complete);
         video.removeEventListener("loadedmetadata", ready);
         video.removeEventListener("loadeddata", ready);
         cancelAnimationFrame(this.scheduled);
         clearTimeout(this.frameDeadline);
         this.scheduled = 0;
         this.requested = null;
         this.video = null;
         this.revision++;
         this.stopResolving();
         this.setWaiting(false);
      };
   }
   seek(time: number, keepPlaying = false, glide = false, direction?: -1 | 0 | 1): void {
      this.revision++;
      this.clock.set(time, { glide });
      this.requested = time;
      this.requestedDirection = direction;
      this.setWaiting(true);
      if (!keepPlaying) {
         this.onPause();
         this.video?.pause();
      }
      this.flush();
   }
   private flush(): void {
      const video = this.video;
      if (!video?.readyState || video.seeking || this.scheduled || this.resolving || this.requested === null) return;
      const time = this.requested;
      const direction = this.requestedDirection;
      this.requested = null;
      const revision = this.revision;
      // Playback moves on from the target at once, so an exact frame lookup would only delay it.
      if (!this.resolveTime || !video.paused || this.playRequested()) {
         this.clock.resolveFrame(time, time);
         if (video.currentTime !== time) video.currentTime = time;
         this.finishIfReady();
         return;
      }
      this.stopResolving();
      this.resolving = true;
      const attempt = this.attempt;
      const current = () => revision === this.revision && this.video === video;
      const finish = () => {
         if (attempt !== this.attempt) return;
         this.stopResolving();
         this.bumpProgress();
         this.flush();
         this.finishIfReady();
      };
      this.lookupDeadline = setTimeout(() => {
         finish();
         if (!current() || video.currentTime === time) return;
         this.byTime = time;
         video.currentTime = time;
      }, frameLookupMs);
      void this.resolveTime(time, direction)
         .then((resolved) => {
            if (!current() || attempt !== this.attempt) return;
            this.clock.resolveFrame(time, resolved);
            if (video.currentTime !== resolved) video.currentTime = resolved;
         })
         .catch(() => {
            // Keep immediate navigation usable if optional timestamp analysis fails.
            if (current() && attempt === this.attempt) video.currentTime = time;
         })
         .finally(finish);
   }
}
