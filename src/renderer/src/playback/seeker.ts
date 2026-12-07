import type { PlaybackClock } from "./clock";
import { presentationTime } from "./presentation";

/** Let each decode finish instead of starving it with repeated currentTime writes. */
export class PlaybackSeeker {
   private requested: number | null = null;
   private requestedDirection: -1 | 0 | 1 | undefined;
   private video: HTMLVideoElement | null = null;
   private scheduled = 0;
   private frameDeadline: ReturnType<typeof setTimeout> | undefined;
   private revision = 0;
   private lifetime = 0;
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
   /** Counts frames the pipeline produced, so a wait indicator keyed on it can tell a stall
       from continuous skimming, which keeps a request pending without dropping frames. */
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
      this.lifetime++;
      this.revision++;
      this.resolving = false;
      this.requested = null;
      this.resolveTime = resolveTime;
      this.setWaiting(false);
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
   /** Frame export needs a source timestamp even when Chromium cannot decode the preview. */
   captureTime(): Promise<number> {
      if (!this.pending && !this.video?.seeking) return Promise.resolve(this.clock.currentFrame(this.video, false));
      const time = this.clock.get();
      return this.resolveTime ? this.resolveTime(time, this.requestedDirection) : Promise.resolve(time);
   }
   attach(video: HTMLVideoElement): () => void {
      this.video = video;
      const complete = () => {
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
         this.lifetime++;
         this.revision++;
         this.resolving = false;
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
      // One resolve at a time: a seek arriving mid-resolve waits for it, then flushes below.
      if (!video?.readyState || video.seeking || this.scheduled || this.resolving || this.requested === null) return;
      const time = this.requested;
      const direction = this.requestedDirection;
      this.requested = null;
      const revision = this.revision;
      const lifetime = this.lifetime;
      // Playback moves on from the target at once, so an exact frame lookup would only delay it.
      if (!this.resolveTime || !video.paused || this.playRequested()) {
         this.clock.resolveFrame(time, time);
         if (Math.abs(video.currentTime - presentationTime(time)) > 0.00001) video.currentTime = presentationTime(time);
         this.finishIfReady();
         return;
      }
      this.resolving = true;
      void this.resolveTime(time, direction)
         .then((resolved) => {
            if (revision !== this.revision || this.video !== video) return;
            this.clock.resolveFrame(time, resolved);
            if (Math.abs(video.currentTime - presentationTime(resolved)) > 0.0000001) video.currentTime = presentationTime(resolved);
         })
         .catch(() => {
            // Keep immediate navigation usable if optional timestamp analysis fails.
            if (revision === this.revision && this.video === video) video.currentTime = time;
         })
         .finally(() => {
            // A replaced source may already have its own resolve in flight.
            if (lifetime !== this.lifetime) return;
            this.resolving = false;
            this.bumpProgress();
            this.flush();
            this.finishIfReady();
         });
   }
}
