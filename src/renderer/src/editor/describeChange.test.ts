import { expect, it } from "vitest";
import { changedRange, clipChange } from "./describeChange";

const clip = (id: string, start: number, end: number) => ({ id, start, end, color: 0 });
const whole = [clip("a", 0, 10)];
const halves = [clip("a", 0, 4), clip("b", 4, 10)];

it("names each kind of edit in both directions", () => {
   expect(clipChange(whole, halves)).toBe("split");
   expect(clipChange(halves, whole)).toBe("merge");
   expect(clipChange(halves, [halves[1]!])).toBe("delete");
   expect(clipChange([halves[1]!], halves)).toBe("add");
   expect(clipChange(whole, [clip("a", 2, 10)])).toBe("trim");
   expect(clipChange([clip("a", 2, 5)], [clip("x", 0, 2), clip("y", 5, 10)])).toBe("invert");
});
it("tells detected cuts from a split and from an invert", () => {
   expect(clipChange(whole, [clip("a", 0, 2), clip("x", 2, 5), clip("y", 5, 10)])).toBe("detected cuts");
   expect(clipChange(whole, [clip("a", 0, 4), clip("x", 6, 10)])).toBe("detected cuts");
   expect(clipChange(halves, [clip("b", 4, 6), clip("x", 7, 10)])).toBe("detected cuts");
});
it("finds where the timeline changed", () => {
   expect(changedRange(whole, halves)).toEqual({ start: 4, end: 4 });
   expect(changedRange(whole, [clip("a", 0, 7)])).toEqual({ start: 7, end: 10 });
   expect(changedRange([...halves, clip("c", 10, 12)], [halves[0]!, clip("c", 10, 12)])).toEqual({ start: 4, end: 10 });
   expect(changedRange(whole, whole)).toBeNull();
});
