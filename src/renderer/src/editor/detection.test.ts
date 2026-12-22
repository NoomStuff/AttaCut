import { describe, expect, it } from "vitest";
import { chapterSplitTimes, removeRanges, splitAtSceneCuts, type EditDocument } from "./model";

const document: EditDocument = {
   clips: [
      { id: "a", start: 0, end: 4, color: 0 },
      { id: "b", start: 6, end: 10, color: 1 },
   ],
   selectedId: "b",
};
const bounds = (value: EditDocument) => value.clips.map(({ start, end }) => [start, end]);

describe("removing detected ranges", () => {
   it("trims edges, splits a clip around an inner range and keeps identities", () => {
      const next = removeRanges(document, [
         { start: 7, end: 8 },
         { start: 3, end: 6.5 },
      ]);
      expect(bounds(next)).toEqual([
         [0, 3],
         [6.5, 7],
         [8, 10],
      ]);
      expect(next.clips[0]!.id).toBe("a");
      expect(next.clips[1]!.id).toBe("b");
      expect(next.clips[2]!.id).not.toBe("b");
      expect(next.clips[2]!.color).not.toBe(next.clips[1]!.color);
      expect(new Set(next.clips.map((clip) => clip.id)).size).toBe(3);
      expect(next.selectedId).toBe("b");
   });
   it("merges overlapping ranges and ignores invalid ones", () => {
      const next = removeRanges(document, [
         { start: 1, end: 2 },
         { start: 1.5, end: 2.5 },
         { start: 5, end: 4 },
         { start: NaN, end: 3 },
         { start: 4.5, end: 5.5 },
      ]);
      expect(bounds(next)).toEqual([
         [0, 1],
         [2.5, 4],
         [6, 10],
      ]);
      expect(removeRanges(document, [{ start: 4.5, end: 5.5 }])).toBe(document);
      expect(removeRanges(document, [])).toBe(document);
      const tiny: EditDocument = { clips: [{ id: "tiny", start: 1, end: 1.01, color: 0 }], selectedId: "tiny" };
      expect(removeRanges(tiny, [{ start: 3, end: 3 }], 0.04)).toBe(tiny);
   });
   it("drops clips that become empty or shorter than one frame and moves a removed selection forward", () => {
      const next = removeRanges(
         document,
         [
            { start: 0, end: 3.99 },
            { start: 6, end: 10 },
         ],
         0.04
      );
      expect(bounds(next)).toEqual([]);
      expect(next.selectedId).toBeNull();
      const kept = removeRanges(document, [{ start: 5, end: 9.98 }], 0.04);
      expect(bounds(kept)).toEqual([[0, 4]]);
      expect(kept.selectedId).toBe("a");
      expect(bounds(removeRanges(document, [{ start: 6, end: 9.96 }], 0.04))).toEqual([
         [0, 4],
         [9.96, 10],
      ]);
   });
});

describe("chapters", () => {
   it("splits at chapter starts inside the source, once each", () => {
      const chapters = [
         { start: 0, end: 5, title: "Intro" },
         { start: 8, end: 9, title: "B" },
         { start: 5, end: 8, title: "A" },
         { start: 8, end: 9, title: "Duplicate" },
         { start: 10, end: 12, title: "Past the end" },
      ];
      const times = chapterSplitTimes(chapters, 10);
      expect(times).toEqual([5, 8]);
      expect(bounds(splitAtSceneCuts(document, times))).toEqual([
         [0, 4],
         [6, 8],
         [8, 10],
      ]);
      expect(chapterSplitTimes([{ start: 0 }], 10)).toEqual([]);
   });
});
