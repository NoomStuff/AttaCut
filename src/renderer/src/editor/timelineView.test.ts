import { expect, it } from "vitest";
import { frameLevelActive, frameSettle, quantizeToFrame } from "./timelineView";

it("quantizes picks onto the frame grid without leaving the timeline", () => {
   const frame = 1 / 30;
   expect(quantizeToFrame(7.38, frame, 0, 18)).toBeCloseTo(221 * frame, 12);
   expect(quantizeToFrame(0.507, frame, 0, 18)).toBeCloseTo(0.5, 12);
   expect(quantizeToFrame(17.999, frame, 0, 18)).toBe(18);
   expect(quantizeToFrame(-0.2, frame, 0, 18)).toBe(0);
});

it("settles the playhead on its frame before frame level is reached", () => {
   const step = 1 / 30;
   expect(frameSettle(640 * step, step)).toBeCloseTo(0);
   expect(frameSettle(5000 * step, step)).toBe(0);
   const halfway = frameSettle(226 * step, step);
   expect(halfway).toBeGreaterThan(0.4);
   expect(halfway).toBeLessThan(0.6);
   expect(frameSettle(80 * step, step)).toBeCloseTo(1);
   expect(frameLevelActive(80 * step, step)).toBe(true);
   expect(frameSettle(15 * step, step)).toBe(1);
});
