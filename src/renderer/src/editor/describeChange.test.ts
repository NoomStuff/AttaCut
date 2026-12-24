import { expect, it } from "vitest";
import { changedRange, changeName } from "./describeChange";

const clip = (id: string, start: number, end: number) => ({ id, start, end, color: 0 });
const whole = [clip("a", 0, 10)];
const halves = [clip("a", 0, 4), clip("b", 4, 10)];

it("names each kind of edit in both directions", () => {
   expect(changeName(whole, halves)).toBe("split");
   expect(changeName(halves, whole)).toBe("merge");
   expect(changeName(halves, [halves[1]!])).toBe("delete");
   expect(changeName([halves[1]!], halves)).toBe("add");
   expect(changeName(whole, [clip("a", 2, 10)])).toBe("trim");
   expect(changeName([clip("a", 2, 5)], [clip("x", 0, 2), clip("y", 5, 10)])).toBe("invert");
});
it("tells detected cuts from a split and from an invert", () => {
   expect(changeName(whole, [clip("a", 0, 2), clip("x", 2, 5), clip("y", 5, 10)])).toBe("detected cuts");
   expect(changeName(whole, [clip("a", 0, 4), clip("x", 6, 10)])).toBe("detected cuts");
   expect(changeName(halves, [clip("b", 4, 6), clip("x", 7, 10)])).toBe("detected cuts");
});
it("finds where the timeline changed", () => {
   expect(changedRange(whole, halves)).toEqual({ start: 4, end: 4 });
   expect(changedRange(whole, [clip("a", 0, 7)])).toEqual({ start: 7, end: 10 });
   expect(changedRange([...halves, clip("c", 10, 12)], [halves[0]!, clip("c", 10, 12)])).toEqual({ start: 4, end: 10 });
   expect(changedRange(whole, whole)).toBeNull();
});
