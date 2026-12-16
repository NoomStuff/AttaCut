import type { MediaSource } from "../../../shared/types";
import type { VideoPlayer } from "./player";

export interface PlaybackState {
   sourceId: string | null;
   failed: boolean;
   intent: "paused" | "requested" | "playing";
   showWait: boolean;
}

/** Owns which source the player shows and the user's play intent, apart from player events. */
export class PlaybackController {
   private state: PlaybackState = { sourceId: null, failed: false, intent: "paused", showWait: false };
   private listeners = new Set<() => void>();
   previewEnd: number | null = null;
   /** Playback stopped by reaching the end, not by a pause. Moving the playhead from there may play again. */
   reachedEnd = false;
   readonly video: VideoPlayer;
   constructor(video: VideoPlayer) {
      this.video = video;
   }
   get = (): PlaybackState => this.state;
   subscribe = (listener: () => void): (() => void) => {
      this.listeners.add(listener);
      return () => {
         this.listeners.delete(listener);
      };
   };
   private set(state: PlaybackState): void {
      this.state = state;
      for (const listener of this.listeners) listener();
   }
   invalidate(): void {
      this.previewEnd = null;
      this.reachedEnd = false;
      this.pause();
   }
   /** Shows `source` from `at` seconds. */
   source(source: MediaSource, at = 0): void {
      this.previewEnd = null;
      this.reachedEnd = false;
      this.set({ sourceId: source.id, failed: false, intent: "paused", showWait: false });
      void this.video.load(source, at);
   }
   /** Lets go of the source file, keeping the picture on screen until `source` shows it again. */
   release(): void {
      this.previewEnd = null;
      this.pause();
      this.video.release();
   }
   request(showWait: boolean): void {
      this.reachedEnd = false;
      if (this.state.intent === "requested" && (!showWait || this.state.showWait)) return;
      this.set({ ...this.state, intent: "requested", showWait: this.state.showWait || showWait });
   }
   pause(): void {
      this.video.pause();
      if (this.state.intent === "paused") return;
      this.set({ ...this.state, intent: "paused", showWait: false });
   }
   playing(): void {
      if (this.state.intent !== "requested") return;
      this.set({ ...this.state, intent: "playing", showWait: false });
   }
   fail(): void {
      if (this.state.sourceId) this.set({ ...this.state, failed: true, intent: "paused", showWait: false });
   }
}
