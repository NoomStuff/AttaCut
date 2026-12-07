import { describe, expect, it } from "vitest";
import { removeRanges, type EditDocument } from "./model";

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
      // Exactly one frame survives.
      expect(bounds(removeRanges(document, [{ start: 6, end: 9.96 }], 0.04))).toEqual([
         [0, 4],
         [9.96, 10],
      ]);
   });
});
