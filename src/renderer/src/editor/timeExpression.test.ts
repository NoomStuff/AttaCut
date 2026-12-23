import { expect, it } from "vitest";
import { evaluateTime } from "./timeExpression";

const context = { value: 10.004, start: 10.004, end: 40, playhead: 25, frameRate: 25 };
const cases = (expected: Record<string, number>) => {
   for (const [text, seconds] of Object.entries(expected)) expect(evaluateTime(text, context), text).toBeCloseTo(seconds, 6);
};

it("reads times in the notations people type and paste", () => {
   cases({
      "83.45": 83.45,
      ",5": 0.5,
      "1:23.45": 83.45,
      "1:23,45": 83.45,
      "1.23.45": 83.45,
      "1 23.45": 83.45,
      ":30": 30,
      "2:": 120,
      "1:75": 135,
      "1:02:03": 3723,
      "0:01:02:05": 62.2,
      "1h2m3.5s": 3723.5,
      "1m30": 90,
      "1h30": 5400,
      "2 min 5 sec": 125,
      "500ms": 0.5,
      "50 frames": 2,
      "t=90s": 90,
   });
});
it("does the math, multiplication first", () => {
   cases({
      "1:00+30": 90,
      "1:00 - 1.5s": 58.5,
      "1:00+10*2": 80,
      "(1:00+10)*2": 140,
      "2x1:00": 120,
      "1:00/4": 15,
      "1:00 − 0:10 × 2 ÷ 4": 55,
      "1:00+-5": 55,
   });
});
it("starts from the current time after a leading operator, and keeps its exact value", () => {
   cases({ "+5": 15.004, "-2.5": 7.504, "*2": 20.008, "/2 + 1": 6.002, "+1f": 10.044, "0:10.00+5": 15.004 });
});
it("knows the clip and the playhead", () => {
   cases({ "end-5": 35, "start + 10": 20.004, now: 25, "start+length/2": 25.002 });
});
it("makes do with an unfinished sum", () => {
   cases({ "1:00+": 60, "(1:00+5": 65 });
});
it("rejects what isn't a time", () => {
   for (const text of ["", " ", ":", ".", "+", "abc", "1.5:30", "5/0", "1:00)", "5 apples", "1:2:3:4:5", "10s5"])
      expect(evaluateTime(text, context), text).toBeNull();
   expect(evaluateTime("12f", { ...context, frameRate: null })).toBeNull();
});
