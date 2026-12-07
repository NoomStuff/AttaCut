import { describe, expect, it } from "vitest";
import { mergePair, mergeClips, invertClips, canSplit, editorReducer, emptyEditor, insideClip, minClipLength, splitClip, timeEpsilon, trimClip } from "./model";
import type { EditDocument } from "./model";
const source: EditDocument = { clips: [{ id: "a", start: 0, end: 120, color: 0 }], selectedId: "a" };
describe("source-time editing", () => {
   it("resolves committed timestamps without adding undo steps or accepting a late reply", () => {
      const requested = trimClip(source, "a", "start", 1.25, 120);
      const committed = editorReducer({ ...emptyEditor, document: source }, { type: "commit", document: requested });
      const resolved = editorReducer(committed, { type: "resolve", document: requested, times: new Map([[1.25, 1.266666]]) });
      expect(resolved.document.clips[0]!.start).toBe(1.266666);
      expect(resolved.past).toHaveLength(1);
      expect(resolved.past[0]).toBe(committed.past[0]);
      expect(editorReducer(resolved, { type: "undo" }).document).toEqual(source);
      const newer = editorReducer(committed, { type: "commit", document: trimClip(requested, "a", "start", 2, 120) });
      expect(editorReducer(newer, { type: "resolve", document: requested, times: new Map([[1.25, 1.266666]]) })).toBe(newer);
   });
   it("splits, trims a gap, and undoes the whole edit without moving other clips", () => {
      const trimmed = trimClip(trimClip(source, "a", "start", 10, 120), "a", "end", 100, 120);
      const split = splitClip(trimmed, "a", 40);
      const right = split.clips[1]!;
      const state = editorReducer({ ...emptyEditor, document: split }, { type: "commit", document: trimClip(split, right.id, "start", 55, 120) });
      expect(state.document.clips.map(({ start, end }) => [start, end])).toEqual([
         [10, 40],
         [55, 100],
      ]);
      expect(editorReducer(state, { type: "undo" }).document).toEqual(split);
   });
   it("restores undo and redo history with a loaded document", () => {
      const past = [{ clips: [], selectedId: null }];
      const future = [source];
      const loaded = editorReducer(emptyEditor, { type: "load", document: source, past, future });
      expect(loaded.past).toEqual(past);
      expect(loaded.future).toEqual(future);
      expect(editorReducer(loaded, { type: "undo" }).document).toEqual(past[0]);
      expect(editorReducer(editorReducer(loaded, { type: "undo" }), { type: "redo" }).document).toEqual(loaded.document);
   });
});
describe("playhead inclusion", () => {
   const clips = [
      { id: "a", start: 0, end: 10, color: 0 },
      { id: "b", start: 20, end: 30, color: 1 },
   ];
   it("counts exact boundaries and sub-step rounding as kept", () => {
      expect(insideClip(clips, 0, 30)).toBe(true);
      expect(insideClip(clips, 10, 30)).toBe(true);
      expect(insideClip(clips, 20, 30)).toBe(true);
      expect(insideClip(clips, 10 + timeEpsilon / 2, 30)).toBe(true);
      expect(insideClip(clips, 10 - timeEpsilon / 2, 30)).toBe(true);
      expect(insideClip(clips, 30 + 0.0000009, 30)).toBe(true);
      expect(insideClip(clips, -0.0000009, 30)).toBe(true);
   });
});

it("allows one-frame clips at either end of a split or trim", () => {
   const floor = minClipLength(1 / 30);
   expect(floor).toBeCloseTo(1 / 30);
   expect(splitClip(source, "a", 1 / 30, floor).clips).toHaveLength(2);
   expect(splitClip(source, "a", 120 - 1 / 30, floor).clips).toHaveLength(2);
   expect(trimClip(source, "a", "start", 120, 120, floor).clips[0]!.start).toBeCloseTo(120 - floor);
});

it("switches from merge to split on the next frame despite microsecond rounding", () => {
   const document = {
      selectedId: "b",
      clips: [
         { id: "a", start: 0, end: 4, color: 0 },
         { id: "b", start: 4, end: 4.1, color: 1 },
      ],
   };
   const frame = 1 / 30;
   expect(mergePair(document, 4, frame, frame / 2)).toBe(0);
   expect(canSplit(document, "b", 4, frame)).toBe(false);
   for (const time of [4.033333, 4.066667]) {
      expect(mergePair(document, time, frame, frame / 2)).toBe(-1);
      expect(canSplit(document, "b", time, frame)).toBe(true);
   }
   expect(canSplit(document, "b", 4 + frame / 2, frame)).toBe(false);
});

it("splits a two-frame clip when container timestamps round the frame duration", () => {
   const frame = 1 / 30; // 33.367 ms
   const rounded = 0.033; // a Matroska millisecond grid
   const document = { selectedId: "a", clips: [{ id: "a", start: 0.5, end: 0.5 + 2 * rounded, color: 0 }] };
   expect(canSplit(document, "a", 0.5 + rounded, frame)).toBe(true);
   expect(canSplit(document, "a", 0.5 + frame, frame)).toBe(true);
   expect(canSplit(document, "a", 0.5 + rounded / 2, frame)).toBe(false);
});

describe("merge and playhead targeting", () => {
   it("merges a split in one undoable edit", () => {
      const split = splitClip(source, "a", 40);
      expect(mergePair(split, 40, 1 / 30, 0.1)).toBe(0);
      expect(mergePair(split, 41, 1 / 30, 0.1)).toBe(-1);
      const merged = mergeClips(split, 0);
      expect(merged).toEqual(source);
      const state = editorReducer({ ...emptyEditor, document: split }, { type: "commit", document: merged });
      expect(editorReducer(state, { type: "undo" }).document).toEqual(split);
   });
});

describe("inverting clips", () => {
   const clip = (id: string, start: number, end: number, color = 0) => ({ id, start, end, color });
   it("turns every gap into a clip, skipping slivers between touching clips", () => {
      const document: EditDocument = { clips: [clip("a", 1, 3.99), clip("b", 4, 6, 1), clip("c", 8, 10, 2)], selectedId: "b" };
      const inverted = invertClips(document, 10, 0.02);
      expect(inverted.clips.map(({ start, end }) => [start, end])).toEqual([
         [0, 1],
         [6, 8],
      ]);
      expect(new Set(inverted.clips.map((item) => item.color)).size).toBe(2);
      expect(inverted.selectedId).toBe(inverted.clips[0]!.id);
      expect(invertClips(inverted, 10, 0.02).clips.map(({ start, end }) => [start, end])).toEqual([
         [1, 6],
         [8, 10],
      ]);
   });
});
