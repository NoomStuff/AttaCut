import { expect, it, vi } from "vitest";
import type { MediaSource } from "../../../shared/types";
import { PlaybackController } from "./controller";
import { connectPlayback } from "./transport";
import { PlaybackSeeker } from "./seeker";
import { PlaybackClock } from "./clock";
import type { VideoPlayer } from "./player";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const source = { id: "source", url: "source" } as MediaSource;
function fakePlayer(readyState: number) {
   return Object.assign(new EventTarget(), {
      readyState,
      source,
      currentSrc: "source",
      seeking: false,
      paused: true,
      currentTime: 0,
      frameTime: 0,
      play: vi.fn(async () => {}),
      pause: vi.fn(),
      load: vi.fn(async () => {}),
   });
}
function setup() {
   const video = fakePlayer(0);
   const playback = new PlaybackController(video as unknown as VideoPlayer);
   playback.source(source);
   const failure = vi.fn();
   const seeker = new PlaybackSeeker(new PlaybackClock());
   const disconnect = connectPlayback(video as unknown as VideoPlayer, playback, seeker, failure);
   return { playback, video, seeker, failure, disconnect };
}

it("waits for the requested frame before starting clip playback", async () => {
   vi.stubGlobal("cancelAnimationFrame", vi.fn());
   const { playback, video, seeker, disconnect } = setup();
   const detach = seeker.attach(video as unknown as VideoPlayer);
   try {
      video.readyState = 2;
      let finish!: (time: number) => void;
      seeker.configure(
         () =>
            new Promise((resolve) => {
               finish = resolve;
            })
      );
      seeker.seek(6, true);
      playback.request(true);
      await flush();
      expect(video.play).not.toHaveBeenCalled();
      finish(6);
      await flush();
      expect(video.currentTime).toBeCloseTo(6, 5);
      expect(video.play).toHaveBeenCalledOnce();
   } finally {
      disconnect();
      detach();
      vi.unstubAllGlobals();
   }
});

it("starts a requested play at the target without waiting for an exact frame lookup", () => {
   vi.stubGlobal("cancelAnimationFrame", vi.fn());
   const video = fakePlayer(2);
   const playback = new PlaybackController(video as unknown as VideoPlayer);
   playback.source(source);
   const seeker = new PlaybackSeeker(new PlaybackClock(), undefined, () => playback.get().intent !== "paused");
   const detach = seeker.attach(video as unknown as VideoPlayer);
   try {
      const lookup = vi.fn(() => new Promise<number>(() => {}));
      seeker.configure(lookup);
      playback.request(true);
      seeker.seek(6, true);
      expect(lookup).not.toHaveBeenCalled();
      expect(video.currentTime).toBeCloseTo(6, 5);
   } finally {
      detach();
      vi.unstubAllGlobals();
   }
});

it("seeks by time while a long recording's frames are still being listed, and edits at the frame it shows", async () => {
   vi.useFakeTimers();
   vi.stubGlobal("cancelAnimationFrame", vi.fn());
   vi.stubGlobal("requestAnimationFrame", (frame: () => void) => setTimeout(frame, 16));
   const video = fakePlayer(2);
   const seeker = new PlaybackSeeker(new PlaybackClock());
   const detach = seeker.attach(video as unknown as VideoPlayer);
   try {
      let list!: () => void;
      const listed = new Promise<void>((resolve) => (list = resolve));
      seeker.configure((time) => listed.then(() => Math.round(time)));
      for (const time of [6.4, 9.7]) {
         seeker.seek(time);
         await vi.advanceTimersByTimeAsync(1000);
         expect(video.currentTime).toBe(time);
         video.frameTime = Math.floor(time);
         video.dispatchEvent(new Event("seeked"));
         await vi.advanceTimersByTimeAsync(1000);
         expect(seeker.getWaiting()).toBe(false);
         expect(await seeker.captureTime()).toBe(Math.floor(time));
      }
      list();
      await vi.advanceTimersByTimeAsync(1000);
      expect(video.currentTime).toBe(9.7);
   } finally {
      detach();
      vi.unstubAllGlobals();
      vi.useRealTimers();
   }
});
