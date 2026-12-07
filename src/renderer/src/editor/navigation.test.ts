import { expect, it } from "vitest";
import { clipFloor, resolveBoundary, snapBoundary } from "./navigation";
const clips = [
   { id: "a", start: 1, end: 4, color: 0 },
   { id: "b", start: 7, end: 10, color: 1 },
];
it("snaps to valid keys without crossing neighboring clips", () => {
   const document = { clips, selectedId: "b" };
   expect(snapBoundary(document, "b", "start", 3.6, [0, 2, 6, 8, 10], 12)).toBe(6);
   expect(snapBoundary(document, "a", "end", 6.7, [0, 2, 6, 8, 10], 12)).toBe(6);
   expect(snapBoundary(document, "a", "end", 3, [0], 12)).toBe(4);
});
it("floors boundaries without expanding already shorter clips", () => {
   const document = { clips: [{ id: "s", start: 5, end: 5.005, color: 0 }], selectedId: "s" };
   const drag = { duration: 12, frameStep: 0.01 };
   expect(clipFloor(document, "s", 0.01)).toBeCloseTo(0.005);
   expect(resolveBoundary(document, "s", "end", 5, { ...drag, snapping: false })).toBeCloseTo(5.005);
});
