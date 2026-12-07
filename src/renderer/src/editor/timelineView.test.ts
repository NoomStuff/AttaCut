import { expect, it } from "vitest";
import { quantizeToFrame } from "./timelineView";

it("quantizes picks onto the frame grid without leaving the timeline", () => {
   const frame = 1 / 30;
   expect(quantizeToFrame(7.38, frame, 0, 18)).toBeCloseTo(221 * frame, 12);
   expect(quantizeToFrame(0.507, frame, 0, 18)).toBeCloseTo(0.5, 12);
   expect(quantizeToFrame(17.999, frame, 0, 18)).toBe(18);
   expect(quantizeToFrame(-0.2, frame, 0, 18)).toBe(0);
});
