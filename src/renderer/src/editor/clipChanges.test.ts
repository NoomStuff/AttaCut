import { expect, it } from "vitest";
import { clipChanges } from "./clipChanges";

const whole = [{ id: "a", start: 0, end: 10, color: 0 }];
const halves = [
   { id: "a", start: 0, end: 4, color: 0 },
   { id: "b", start: 4, end: 10, color: 1 },
];

it("flashes both parts of a split at the new cut", () => {
   expect([...clipChanges(whole, halves).flashes]).toEqual([
      ["a", ["end"]],
      ["b", ["start"]],
   ]);
});

it("closes the seam of a merge and flashes the whole clip", () => {
   const { exiting, flashes, seams } = clipChanges(halves, whole);
   expect([...flashes]).toEqual([["a", []]]);
   expect(seams).toEqual([{ time: 4, color: 1 }]);
   expect(exiting).toEqual([{ clip: halves[1], index: 1, absorbed: true }]);
});

it("adds and deletes clips without a flash", () => {
   const deleted = clipChanges(halves, halves.slice(0, 1));
   expect(deleted.flashes.size).toBe(0);
   expect(deleted.exiting).toEqual([{ clip: halves[1], index: 1, absorbed: false }]);
   expect(clipChanges(halves.slice(0, 1), halves).flashes.size).toBe(0);
});
