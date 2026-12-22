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

it("closes the seam of a merge without a flash", () => {
   const { flashes, seams } = clipChanges(halves, whole);
   expect(flashes.size).toBe(0);
   expect(seams).toEqual([{ time: 4, color: 1 }]);
});

it("adds and deletes clips without a flash", () => {
   expect(clipChanges(halves, halves.slice(0, 1)).flashes.size).toBe(0);
   expect(clipChanges(halves.slice(0, 1), halves).flashes.size).toBe(0);
});
