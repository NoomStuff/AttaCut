import { expect, it, vi } from "vitest";
import type { MediaSource } from "../../../shared/types";
import { PlaybackController } from "./controller";
import { connectPlayback } from "./transport";
import { PlaybackSeeker } from "./seeker";
import { PlaybackClock } from "./clock";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
function setup() {
   const playback = new PlaybackController();
   playback.source({ id: "source", url: "source" } as MediaSource);
   const video = Object.assign(new EventTarget(), {
      readyState: 0,
      currentSrc: "source",
      seeking: false,
      paused: true,
      currentTime: 0,
      play: vi.fn(async () => {}),
   });
   const failure = vi.fn();
   const seeker = new PlaybackSeeker(new PlaybackClock());
   const disconnect = connectPlayback(video as unknown as HTMLVideoElement, playback, seeker, failure);
   return { playback, video, seeker, failure, disconnect };
}

it("waits for the requested frame before starting clip playback", async () => {
   vi.stubGlobal("cancelAnimationFrame", vi.fn());
   const { playback, video, seeker, disconnect } = setup();
   const detach = seeker.attach(video as unknown as HTMLVideoElement);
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
   const playback = new PlaybackController();
   playback.source({ id: "source", url: "source" } as MediaSource);
   const video = Object.assign(new EventTarget(), { readyState: 2, currentSrc: "source", seeking: false, paused: true, currentTime: 0 });
   const seeker = new PlaybackSeeker(new PlaybackClock(), undefined, () => playback.get().intent !== "paused");
   const detach = seeker.attach(video as unknown as HTMLVideoElement);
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
