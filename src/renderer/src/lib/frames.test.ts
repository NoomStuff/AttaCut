import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MediaSource } from "../../../shared/types";
import { neighborTime, sourceFrames } from "./frames";

const step = 1 / 60;
const source = (id: string) => ({ id, duration: 10, clock: { num: 1, den: 60, origin: 0 } }) as MediaSource;
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
   vi.useRealTimers();
   vi.unstubAllGlobals();
});

it("steps by the frame rate while a long recording's frames are still being listed", async () => {
   vi.stubGlobal("window", { desktop: { frames: () => new Promise(() => {}) } });
   for (const direction of [-1, 1] as const) {
      const landing = neighborTime(source("listing"), 5, direction, step);
      await vi.advanceTimersByTimeAsync(1000);
      const frame = (await landing) * 60;
      // Inside the neighboring frame and nearest to its start.
      expect(Math.floor(frame)).toBe(300 + direction);
      expect(Math.round(frame)).toBe(300 + direction);
   }
});

it("steps to the listed frame when frames are uneven", async () => {
   vi.stubGlobal("window", { desktop: { frames: async () => ({ frames: Float64Array.of(0, 7, 9, 30), keys: Float64Array.of(0) }) } });
   const uneven = source("listed");
   await sourceFrames(uneven);
   expect(await neighborTime(uneven, 9 / 60, 1, step)).toBe(30 / 60);
   expect(await neighborTime(uneven, 9 / 60, -1, step)).toBe(7 / 60);
});
