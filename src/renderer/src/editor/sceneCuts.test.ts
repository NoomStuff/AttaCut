import { expect, it } from "vitest";
import { editorReducer, emptyEditor, splitAtSceneCuts, type EditDocument } from "./model";

const document: EditDocument = {
   clips: [
      { id: "a", start: 0, end: 4, color: 0 },
      { id: "b", start: 6, end: 10, color: 1 },
   ],
   selectedId: "a",
};

it("splits only kept footage, preserves boundaries and selection, and undoes the scan in one step", () => {
   const next = splitAtSceneCuts(document, [8, 2, 2, 0, 4, 5, 6, 10, NaN, Infinity]);
   expect(next.clips.map(({ start, end }) => [start, end])).toEqual([
      [0, 2],
      [2, 4],
      [6, 8],
      [8, 10],
   ]);
   expect(next.selectedId).toBe("a");
   expect(next.clips[0]!.id).toBe("a");
   expect(next.clips[2]!.id).toBe("b");
   const edited = editorReducer({ ...emptyEditor, document }, { type: "commit", document: next });
   expect(editorReducer(edited, { type: "undo" }).document).toBe(document);
   expect(editorReducer(editorReducer(edited, { type: "undo" }), { type: "redo" }).document).toBe(next);
   expect(splitAtSceneCuts(next, [2, 8])).toBe(next);
});
