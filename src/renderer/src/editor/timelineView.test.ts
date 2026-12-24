import { expect, it } from "vitest";
import { frameLevelActive, frameSettle, heldViewStart, quantizeToFrame, restingTime } from "./timelineView";

it("quantizes picks onto the frame grid without leaving the timeline", () => {
   const frame = 1 / 30;
   expect(quantizeToFrame(7.38, frame, 0, 18)).toBeCloseTo(221 * frame, 12);
   expect(quantizeToFrame(0.507, frame, 0, 18)).toBeCloseTo(0.5, 12);
   expect(quantizeToFrame(17.999, frame, 0, 18)).toBe(18);
   expect(quantizeToFrame(-0.2, frame, 0, 18)).toBe(0);
});

it("settles the playhead on its frame before frame level is reached", () => {
   const step = 1 / 30;
   expect(frameSettle(320 * step, step)).toBeCloseTo(0);
   expect(frameSettle(5000 * step, step)).toBe(0);
   const halfway = frameSettle(160 * step, step);
   expect(halfway).toBeGreaterThan(0.4);
   expect(halfway).toBeLessThan(0.6);
   expect(frameSettle(80 * step, step)).toBeCloseTo(1);
   expect(frameLevelActive(80 * step, step)).toBe(true);
   expect(frameSettle(15 * step, step)).toBe(1);
});

it("rests on the last frame or on the end of the video, whichever is nearer", () => {
   const at = (time: number, frame: number) => restingTime(time, frame, 0.033, 3.967, 4.09);
   expect(at(2.01, 2)).toBe(2);
   expect(at(3.98, 3.967)).toBe(3.967);
   expect(at(4.02, 3.967)).toBe(4.02);
   expect(at(4.08, 3.967)).toBe(4.09);
   expect(at(4.09, 4.09)).toBe(4.09);
});

it("keeps the held point of the overview frame under the pointer while the zoom changes", () => {
   const hold = { pointer: 0.5, grab: 0.25, minimum: 0.01 };
   for (const length of [40, 10, 0.2]) {
      const share = Math.max(hold.minimum, length / 100);
      const left = (heldViewStart(hold, length, 100) / (100 - length)) * (1 - share);
      expect(left + hold.grab * share).toBeCloseTo(hold.pointer);
   }
   expect(heldViewStart({ ...hold, pointer: 1.2 }, 10, 100)).toBe(90);
   expect(heldViewStart(hold, 100, 100)).toBe(0);
});
