import type { Clip } from "../../../shared/types";

export interface ExitingClip {
   clip: Clip;
   index: number;
   /** Only this part of the clip went. The rest of it is still there. */
   part: boolean;
}

/**
 * Classify edits by their kept ranges, including undo/redo of splits and merges. An edit that `carved` parts out of
 * clips shows those parts leaving. Dragging a handle shortens a clip too, but there the edge itself is the motion.
 */
export function clipChanges(previous: Clip[], next: Clip[], carved = false) {
   const entering: string[] = [];
   const exiting: ExitingClip[] = [];
   const flashes = new Map<string, ("start" | "end")[]>();
   const seams: { time: number; color: number }[] = [];
   const previousIds = new Set(previous.map((clip) => clip.id));
   const nextIds = new Set(next.map((clip) => clip.id));
   const contains = (outer: Clip, inner: Clip) => outer.start <= inner.start && outer.end >= inner.end;
   for (const clip of next) {
      if (previousIds.has(clip.id)) continue;
      const parent = previous.find((old) => contains(old, clip));
      if (!parent) entering.push(clip.id);
      else {
         for (const part of next.filter((item) => contains(parent, item))) {
            flashes.set(
               part.id,
               (["start", "end"] as const).filter((side) => part[side] > parent.start && part[side] < parent.end)
            );
         }
      }
   }
   previous.forEach((clip, index) => {
      const left = carved ? next.filter((item) => contains(clip, item)) : [];
      let from = clip.start;
      for (const piece of left) {
         flashes.set(
            piece.id,
            (["start", "end"] as const).filter((side) => piece[side] !== clip[side])
         );
         if (piece.start > from) exiting.push({ clip: { ...clip, start: from, end: piece.start }, index, part: true });
         from = piece.end;
      }
      if (left.length && from < clip.end) exiting.push({ clip: { ...clip, start: from }, index, part: true });
      if (nextIds.has(clip.id)) return;
      const merged = next.find((item) => contains(item, clip));
      if (!merged) exiting.push({ clip, index, part: false });
      else {
         flashes.set(merged.id, []);
         for (const time of [clip.start, clip.end]) {
            if (time > merged.start && time < merged.end && !seams.some((seam) => seam.time === time)) seams.push({ time, color: clip.color });
         }
      }
   });
   return { entering, exiting, flashes, seams };
}
