import { expect, it } from "vitest";
import { parseTime } from "./time";

it("reads times with a point or a comma, and rejects what isn't a time", () => {
   expect(parseTime("1:23.45")).toBeCloseTo(83.45);
   expect(parseTime("1:23,45")).toBeCloseTo(83.45);
   expect(parseTime(",5")).toBe(0.5);
   expect(parseTime("1:02:03")).toBe(3723);
   for (const text of ["", ":", ".", "1:60", "1.5:30", "1,2,3", "abc"]) expect(parseTime(text)).toBeNull();
});
