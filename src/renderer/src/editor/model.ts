import { sameCrop } from "../../../shared/crop";
import type { Clip, Crop } from "../../../shared/types";
import { clipLimit, undoLimit } from "../../../shared/defaults";
import { clamp } from "../../../shared/time";
import { clipColors } from "./colors";

export interface EditDocument {
   clips: Clip[];
   selectedId: string | null;
   /** The part of the picture that is kept, when that is not all of it. */
   crop?: Crop | undefined;
}
export interface EditorState {
   group?: string;
   document: EditDocument;
   past: EditDocument[];
   future: EditDocument[];
}
export type EditAction =
   | { type: "load"; document: EditDocument; past?: EditDocument[]; future?: EditDocument[] }
   | { type: "commit"; document: EditDocument; group?: string }
   | { type: "crop"; crop: Crop | undefined }
   | { type: "resolve"; document: EditDocument; times: Map<number, number> }
   | { type: "undo" }
   | { type: "redo" };
export const emptyEditor: EditorState = { document: { clips: [], selectedId: null }, past: [], future: [] };
/** Documents whose every boundary is a frame, by the frame times that say so. A long history then resolves only its newest edit. */
const settledDocuments = new WeakMap<Map<number, number>, WeakSet<EditDocument>>();
export function editorReducer(state: EditorState, action: EditAction): EditorState {
   switch (action.type) {
      case "load":
         return {
            document: action.document,
            past: action.past ?? [],
            future: action.future ?? [],
         };
      case "resolve": {
         if (state.document !== action.document) return state;
         const { times } = action;
         let settled = settledDocuments.get(times);
         if (!settled) settledDocuments.set(times, (settled = new WeakSet()));
         const resolve = (document: EditDocument): EditDocument => {
            if (settled.has(document)) return document;
            let clips: Clip[] | null = null;
            let known = true;
            for (const [index, clip] of document.clips.entries()) {
               const start = times.get(clip.start);
               const end = times.get(clip.end);
               known &&= start !== undefined && end !== undefined;
               const next = { ...clip, start: start ?? clip.start, end: end ?? clip.end };
               // An older history entry may be shorter than the current source frame.
               // Resolve it when restored rather than producing an invalid saved document.
               if (next.end <= next.start) return document;
               if (next.start === clip.start && next.end === clip.end) continue;
               clips ??= document.clips.slice();
               clips[index] = next;
            }
            const result = clips ? { ...document, clips } : document;
            if (known) settled.add(result);
            return result;
         };
         const document = resolve(state.document);
         const past = state.past.map(resolve);
         const future = state.future.map(resolve);
         if (
            document === state.document &&
            past.every((document, index) => document === state.past[index]) &&
            future.every((document, index) => document === state.future[index])
         )
            return state;
         return { ...state, document, past, future };
      }
      case "commit": {
         if (
            state.document.clips === action.document.clips ||
            (state.document.clips.length === action.document.clips.length &&
               state.document.clips.every((clip, index) => {
                  const next = action.document.clips[index]!;
                  return clip.id === next.id && clip.start === next.start && clip.end === next.end && clip.color === next.color;
               }))
         )
            return state;
         return {
            // Clip edits build a new document from the clips alone.
            document: state.document.crop ? { ...action.document, crop: state.document.crop } : action.document,
            past: action.group && action.group === state.group ? state.past : [...state.past, state.document].slice(-undoLimit),
            future: [],
            ...(action.group ? { group: action.group } : {}),
         };
      }
      case "crop": {
         if (sameCrop(state.document.crop, action.crop)) return state;
         const { clips, selectedId } = state.document;
         return {
            document: { clips, selectedId, ...(action.crop ? { crop: action.crop } : {}) },
            past: [...state.past, state.document].slice(-undoLimit),
            future: [],
         };
      }
      case "undo": {
         const previous = state.past.at(-1);
         return previous ? { document: previous, past: state.past.slice(0, -1), future: [state.document, ...state.future] } : state;
      }
      case "redo": {
         const next = state.future[0];
         return next ? { document: next, past: [...state.past, state.document], future: state.future.slice(1) } : state;
      }
   }
}
export function newDocument(duration: number): EditDocument {
   const clip = { id: crypto.randomUUID(), start: 0, end: duration, color: 0 };
   return { clips: [clip], selectedId: clip.id };
}
export function selectedClip(document: EditDocument): Clip | undefined {
   return document.clips.find((clip) => clip.id === document.selectedId);
}
/** Smallest edit step across the editor; clock noise below it is invisible. */
export const timeEpsilon = 0.001;
/** Smallest kept range is one frame, independent of timeline zoom. */
export function minClipLength(frameStep: number): number {
   return Math.max(timeEpsilon, frameStep);
}
/**
 * Whether a playhead position counts as kept. Boundaries are inclusive within one edit step,
 * since media clocks round positions by fractions of a step and exact comparisons would make
 * boundary UI flicker.
 */
export function insideClip(clips: Clip[], time: number, duration: number): boolean {
   return clips.some(
      (clip) => time >= clip.start - timeEpsilon && (time <= clip.end + timeEpsilon || (clip.end >= duration - timeEpsilon && time <= duration + timeEpsilon))
   );
}
/**
 * Structural edits take their target clip id from the caller. selectedId only records the last
 * edit for persistence, so these functions never derive the target from it.
 */
export function canSplit(document: EditDocument, id: string, time: number, step = timeEpsilon): boolean {
   if (document.clips.length >= clipLimit) return false;
   const clip = document.clips.find((item) => item.id === id);
   // Frame timestamps round to microseconds and Matroska to milliseconds, so a one-frame clip can land a hair short.
   const precision = 0.000001;
   const slack = Math.min(0.002, step / 4);
   return !!clip && time > clip.start && time < clip.end && time >= clip.start + step - slack - precision && time <= clip.end - step + slack + precision;
}
export function splitClip(document: EditDocument, id: string, time: number, step = timeEpsilon): EditDocument {
   if (!canSplit(document, id, time, step)) return document;
   const index = document.clips.findIndex((clip) => clip.id === id);
   const nextId = crypto.randomUUID();
   const color = clipColors(document.clips)(document.clips[index], document.clips[index + 1]);
   return {
      clips: document.clips.flatMap((clip) =>
         clip.id === id
            ? [
                 { ...clip, end: time },
                 { ...clip, id: nextId, start: time, color },
              ]
            : [clip]
      ),
      selectedId: nextId,
   };
}
export function trimClip(document: EditDocument, id: string, side: "start" | "end", time: number, duration: number, step = 0.001): EditDocument {
   const index = document.clips.findIndex((clip) => clip.id === id);
   const clip = document.clips[index];
   if (!clip) return document;
   const low = side === "start" ? (document.clips[index - 1]?.end ?? 0) : clip.start + step;
   const high = side === "end" ? (document.clips[index + 1]?.start ?? duration) : clip.end - step;
   const next = { ...clip, [side]: clamp(time, low, high) };
   return { clips: document.clips.map((item) => (item.id === id ? next : item)), selectedId: id };
}
interface Piece {
   start: number;
   end: number;
}
/**
 * Replaces each clip with the pieces `cut` keeps of it. The first piece keeps the clip's id. Refuses an overfull
 * result instead of truncating it, and returns the same document when nothing changed.
 */
function cutClips(document: EditDocument, cut: (clip: Clip) => Piece[], overfull: string): EditDocument {
   const clips: Clip[] = [];
   const nextColor = clipColors(document.clips);
   let changed = false;
   for (const [index, clip] of document.clips.entries()) {
      const pieces = cut(clip);
      if (pieces.length === 1 && pieces[0]!.start === clip.start && pieces[0]!.end === clip.end) {
         clips.push(clip);
         continue;
      }
      changed = true;
      for (const [position, piece] of pieces.entries()) {
         if (clips.length >= clipLimit) throw new Error(overfull);
         clips.push(
            position === 0 ? { ...clip, ...piece } : { ...clip, ...piece, id: crypto.randomUUID(), color: nextColor(clips.at(-1), document.clips[index + 1]) }
         );
      }
   }
   return changed ? { ...document, clips } : document;
}
/** Apply a scan to kept footage only. */
export function splitAtSceneCuts(document: EditDocument, times: number[]): EditDocument {
   const cuts = [...new Set(times.filter(Number.isFinite))].sort((a, b) => a - b);
   let next = 0;
   return cutClips(
      document,
      (clip) => {
         const pieces: Piece[] = [];
         let start = clip.start;
         for (; next < cuts.length && cuts[next]! < clip.end - timeEpsilon; next++) {
            if (cuts[next]! <= start + timeEpsilon) continue;
            pieces.push({ start, end: cuts[next]! });
            start = cuts[next]!;
         }
         return [...pieces, { start, end: clip.end }];
      },
      `These cuts would exceed ${clipLimit} clips. Lower the sensitivity and scan again.`
   );
}
/** Sorted, merged, finite ranges with a positive length. */
function normalizeRanges(ranges: readonly Piece[]): Piece[] {
   const merged: Piece[] = [];
   for (const range of ranges
      .filter((item) => Number.isFinite(item.start) && Number.isFinite(item.end) && item.end > item.start)
      .sort((a, b) => a.start - b.start)) {
      const last = merged.at(-1);
      if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
      else merged.push({ start: range.start, end: range.end });
   }
   return merged;
}
/** Detected ranges worth listing: those that would remove kept footage. */
export function rangesInClips<T extends { start: number; end: number }>(clips: readonly Clip[], ranges: readonly T[]): T[] {
   return ranges.filter((range) => {
      // Clips are in order, so only those from the first one still open at the range's start can share time with it.
      let low = 0;
      for (let high = clips.length; low < high;) {
         const middle = (low + high) >> 1;
         if (clips[middle]!.end <= range.start) low = middle + 1;
         else high = middle;
      }
      for (let index = low; index < clips.length && clips[index]!.start < range.end; index++)
         if (Math.min(range.end, clips[index]!.end) - Math.max(range.start, clips[index]!.start) > timeEpsilon) return true;
      return false;
   });
}
/** Trim ranges out of kept footage. A range inside a clip splits it, and a piece shorter than `minimum` is dropped. */
export function removeRanges(document: EditDocument, ranges: readonly Piece[], minimum = timeEpsilon): EditDocument {
   const removed = normalizeRanges(ranges);
   if (!removed.length) return document;
   let next = 0;
   const { clips } = cutClips(
      document,
      (clip) => {
         const pieces: Piece[] = [];
         let start = clip.start;
         while (next < removed.length && removed[next]!.end <= clip.start) next++;
         // A range that reaches past this clip also cuts the next one, so it stays the first to try.
         for (let index = next; index < removed.length && removed[index]!.start < clip.end; index++) {
            const range = removed[index]!;
            if (range.start > start) pieces.push({ start, end: range.start });
            start = range.end;
         }
         if (start < clip.end) pieces.push({ start, end: clip.end });
         return pieces.filter((piece) => piece.end - piece.start >= minimum - 0.000001);
      },
      `This would exceed ${clipLimit} clips. Raise the minimum length and scan again.`
   );
   if (clips === document.clips) return document;
   if (document.selectedId === null || clips.some((clip) => clip.id === document.selectedId)) return { clips, selectedId: document.selectedId };
   // A removed selection moves to the footage that now follows it.
   const previous = document.clips.find((clip) => clip.id === document.selectedId);
   return { clips, selectedId: (clips.find((clip) => !previous || clip.end > previous.start) ?? clips.at(-1))?.id ?? null };
}
export function chapterSplitTimes(chapters: readonly { start: number }[], duration: number): number[] {
   return [
      ...new Set(chapters.map((chapter) => chapter.start).filter((time) => Number.isFinite(time) && time > timeEpsilon && time < duration - timeEpsilon)),
   ].sort((a, b) => a - b);
}
export function deleteClip(document: EditDocument, id: string): EditDocument {
   const index = document.clips.findIndex((clip) => clip.id === id);
   if (index < 0) return document;
   const clips = document.clips.filter((clip) => clip.id !== id);
   return { clips, selectedId: clips[index]?.id ?? clips[index - 1]?.id ?? null };
}
export function gapAt(document: EditDocument, time: number, duration: number): Piece | null {
   let start = 0;
   for (const clip of document.clips) {
      if (clip.start - start > timeEpsilon && time >= start - timeEpsilon && time <= clip.start + timeEpsilon) return { start, end: clip.start };
      start = clip.end;
   }
   return duration - start > timeEpsilon && time >= start - timeEpsilon && time <= duration + timeEpsilon ? { start, end: duration } : null;
}
export function addGap(document: EditDocument, time: number, duration: number): EditDocument {
   if (document.clips.length >= clipLimit) return document;
   const gap = gapAt(document, time, duration);
   if (!gap) return document;
   const index = document.clips.findIndex((clip) => clip.start >= gap.end);
   const insertion = index < 0 ? document.clips.length : index;
   const clip: Clip = {
      ...gap,
      id: crypto.randomUUID(),
      color: clipColors(document.clips)(document.clips[insertion - 1], document.clips[insertion]),
   };
   const clips = [...document.clips];
   clips.splice(insertion, 0, clip);
   return { clips, selectedId: clip.id };
}
/** The ranges the clips leave out. Gaps under `minimum` are rounding slivers between touching clips, not footage anyone dropped. */
export function clipGaps(clips: readonly Clip[], duration: number, minimum: number): Piece[] {
   const gaps: Piece[] = [];
   let cursor = 0;
   for (const clip of [...clips].sort((a, b) => a.start - b.start)) {
      if (clip.start - cursor >= minimum) gaps.push({ start: cursor, end: clip.start });
      cursor = Math.max(cursor, clip.end);
   }
   if (duration - cursor >= minimum) gaps.push({ start: cursor, end: duration });
   return gaps;
}
export function invertClips(document: EditDocument, duration: number, minimum: number): EditDocument {
   const gaps = clipGaps(document.clips, duration, minimum);
   if (!gaps.length || gaps.length > clipLimit) return document;
   const clips: Clip[] = [];
   const nextColor = clipColors([]);
   for (const gap of gaps) clips.push({ ...gap, id: crypto.randomUUID(), color: nextColor(clips.at(-1)) });
   return { clips, selectedId: clips[0]!.id };
}

export function mergePair(document: EditDocument, time: number, frameStep: number, handleTolerance: number): number {
   let found = -1;
   let distance = Infinity;
   document.clips.slice(0, -1).forEach((left, index) => {
      const right = document.clips[index + 1]!;
      const gap = right.start - left.end;
      const delta = Math.abs(time - (left.end + right.start) / 2);
      if (gap >= 0 && gap <= frameStep + timeEpsilon && delta <= handleTolerance && delta < distance) {
         found = index;
         distance = delta;
      }
   });
   return found;
}
export function mergeClips(document: EditDocument, index: number): EditDocument {
   const left = document.clips[index];
   const right = document.clips[index + 1];
   if (index < 0 || !left || !right) return document;
   return {
      clips: document.clips.flatMap((clip, i) => (i === index ? [{ ...left, end: right.end }] : i === index + 1 ? [] : [clip])),
      selectedId: left.id,
   };
}

/** Interaction memory is independent of selection and survives deletion until the next move/edit. */
export class ClipPriority {
   private last: Clip | undefined;
   /** The gap the last move was over. */
   private gap: { start: number; end: number } | null = null;
   private lastTime: number | null = null;
   private direction: -1 | 0 | 1 = 0;
   remember(clip: Clip | undefined): void {
      this.gap = null;
      this.last = clip;
   }
   resolve(document: EditDocument, time: number, includeDeleted = true): Clip | undefined {
      const contains = (clip: Clip) => time >= clip.start - timeEpsilon && time <= clip.end + timeEpsilon;
      const interior = document.clips.find((clip) => time > clip.start + timeEpsilon && time < clip.end - timeEpsilon);
      if (interior) return interior;
      const remembered = document.clips.find((clip) => clip.id === this.last?.id) ?? (includeDeleted ? this.last : undefined);
      if (remembered && contains(remembered)) return remembered;
      const candidates = document.clips.filter(contains);
      // The frame nearest to a pointer in a gap can start right on the gap's edge, where its time alone would pick the clip.
      if (this.gap && time >= this.gap.start - timeEpsilon && time <= this.gap.end + timeEpsilon) return undefined;
      // At a shared boundary the position alone has no winner. A forward seek keeps the earlier
      // clip, a backward seek the later one. Scrubbing usually settles this from the hovered position instead.
      if (candidates.length > 1 && this.direction !== 0) return this.direction > 0 ? candidates[0]! : candidates.at(-1)!;
      return candidates[0];
   }
   move(document: EditDocument, time: number): void {
      if (this.lastTime !== null && time !== this.lastTime) this.direction = time > this.lastTime ? 1 : -1;
      this.lastTime = time;
      const candidates = document.clips.filter((clip) => time >= clip.start - timeEpsilon && time <= clip.end + timeEpsilon);
      // A clear gap starts a fresh interaction. At an edge, preserve the previous choice.
      this.gap = candidates.length
         ? null
         : {
              start: document.clips.findLast((clip) => clip.end < time)?.end ?? -Infinity,
              end: document.clips.find((clip) => clip.start > time)?.start ?? Infinity,
           };
      if (!candidates.length) this.last = undefined;
      else this.last = this.resolve(document, time);
   }
}
