import { sameCrop } from "../../../shared/crop";
import type { Clip } from "../../../shared/types";
import { timeEpsilon } from "./model";
import type { EditDocument } from "./model";

type Change = "trim" | "split" | "detected cuts" | "merge" | "delete" | "add" | "invert";

const keptTime = (clips: readonly Clip[]) => clips.reduce((sum, clip) => sum + clip.end - clip.start, 0);
const missing = (from: readonly Clip[], to: readonly Clip[]) => {
   const ids = new Set(to.map((clip) => clip.id));
   return from.filter((clip) => !ids.has(clip.id));
};

/** Names the edit that turned one document into the next. */
export function changeName(from: EditDocument, to: EditDocument): Change | "crop" {
   return sameCrop(from.crop, to.crop) ? clipChange(from.clips, to.clips) : "crop";
}
/** Names the edit that turned one timeline into the next. */
export function clipChange(from: readonly Clip[], to: readonly Clip[]): Change {
   const inside = (clip: Clip, clips: readonly Clip[]) => clips.some((item) => item.start <= clip.start && item.end >= clip.end);
   const added = missing(to, from);
   const removed = missing(from, to);
   if (added.length) {
      if (!added.every((clip) => inside(clip, from))) return removed.length ? "invert" : "add";
      // A split adds one clip and loses nothing. Only the detection tool cuts more than that at once.
      return added.length === 1 && keptTime(from) - keptTime(to) < timeEpsilon ? "split" : "detected cuts";
   }
   if (removed.length) return removed.every((clip) => inside(clip, to)) ? "merge" : "delete";
   return "trim";
}

/** Where two timelines differ, or null when they match. */
export function changedRange(from: readonly Clip[], to: readonly Clip[]): { start: number; end: number } | null {
   const edges = (clips: readonly Clip[]) => new Set(clips.flatMap((clip) => [clip.start, clip.end]));
   const [before, after] = [edges(from), edges(to)];
   const moved = [...[...before].filter((time) => !after.has(time)), ...[...after].filter((time) => !before.has(time))];
   const times = moved.length ? moved : [...missing(from, to), ...missing(to, from)].flatMap((clip) => [clip.start, clip.end]);
   return times.length ? { start: Math.min(...times), end: Math.max(...times) } : null;
}
