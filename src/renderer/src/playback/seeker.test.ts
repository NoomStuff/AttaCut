import { expect, it } from "vitest";
import { PlaybackClock } from "./clock";
import type { VideoPlayer } from "./player";

it("uses the resolved seek until the player presents a new frame", () => {
   const clock = new PlaybackClock();
   const video = { currentSrc: "source", currentTime: 5, seeking: false } as VideoPlayer;
   clock.displayFrame("source", 0);
   clock.set(5);
   clock.resolveFrame(5, 5 - 1 / 30);
   expect(clock.currentFrame(video, false)).toBeCloseTo(5 - 1 / 30, 8);
   clock.displayFrame("source", 5);
   expect(clock.currentFrame(video, false)).toBe(5);
   expect(clock.currentFrame(video, true)).toBeCloseTo(5 - 1 / 30, 8);
});
