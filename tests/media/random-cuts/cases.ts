import { simplerSources } from "./source.ts";
import type { SourceSpec } from "./source.ts";
import type { Random } from "./random.ts";

/** Frame numbers of a clip: first included, last excluded. `nudge` moves its times off the frames, by parts of a frame. */
export interface ClipSpec {
   first: number;
   last: number;
   nudge: number;
}
export interface Case {
   source: SourceSpec | { file: string };
   clips: ClipSpec[];
   combined: boolean;
   lossless: boolean;
   container: "auto" | ".mp4" | ".mov" | ".mkv" | ".webm";
   /** Audio tracks to keep by position, or all of them. */
   audio: number[] | null;
}
export interface Shape {
   frames: number;
   keys: number[];
   audioTracks: number;
}

/** A frame near something that has gone wrong before: a keyframe, an end of the file, or just anywhere. */
function boundary(random: Random, { frames, keys }: Shape): number {
   const frame = random.chance(0.5) && keys.length ? random.pick(keys) + random.pick([0, 0, 1, 1, -1, -1, 2, -2, -3]) : random.between(0, frames);
   return Math.max(0, Math.min(frames, frame));
}
export function randomClips(random: Random, shape: Shape): ClipSpec[] {
   const count = random.pick([1, 1, 1, 2, 2, 3, 5]);
   const clips: ClipSpec[] = [];
   for (let index = 0; index < count; index++) {
      let first = random.chance(0.1) ? 0 : boundary(random, shape);
      const previous = clips.at(-1);
      // Clips that touch the one before them, or leave out a single frame.
      if (previous && random.chance(0.35)) first = previous.last + random.pick([0, 0, 1]);
      let last = random.chance(0.12) ? shape.frames : random.chance(0.3) ? first + random.between(1, 4) : boundary(random, shape);
      if (last < first) [first, last] = [last, first];
      if (last === first) last++;
      if (last > shape.frames || clips.some((clip) => first < clip.last && last > clip.first)) continue;
      clips.push({ first, last, nudge: random.chance(0.15) ? Number((random.next() * 0.6 - 0.3).toFixed(2)) : 0 });
   }
   return clips.length ? clips.sort((a, b) => a.first - b.first) : [{ first: Math.floor(shape.frames / 3), last: Math.ceil((shape.frames * 2) / 3), nudge: 0 }];
}
export function randomOptions(random: Random, shape: Shape): Omit<Case, "source" | "clips"> {
   return {
      combined: random.chance(0.6),
      lossless: random.chance(0.15),
      container: random.chance(0.7) ? "auto" : random.pick([".mp4", ".mov", ".mkv", ".webm"] as const),
      audio: shape.audioTracks > 1 && random.chance(0.25) ? [random.between(0, shape.audioTracks - 1)] : null,
   };
}

/** Every way to make a case a little smaller, most drastic first. */
export function* smallerCases(value: Case): Generator<Case> {
   for (const index of value.clips.keys()) if (value.clips.length > 1) yield { ...value, clips: value.clips.filter((_, other) => other !== index) };
   if (value.container !== "auto") yield { ...value, container: "auto" };
   if (value.lossless) yield { ...value, lossless: false };
   if (value.combined && value.clips.length === 1) yield { ...value, combined: false };
   if (value.audio) yield { ...value, audio: null };
   if (!("file" in value.source)) for (const source of simplerSources(value.source)) yield { ...value, source };
   for (const [index, clip] of value.clips.entries()) {
      const change = (next: ClipSpec): Case => ({ ...value, clips: value.clips.map((item, other) => (other === index ? next : item)) });
      if (clip.nudge) yield change({ ...clip, nudge: 0 });
      const length = clip.last - clip.first;
      for (const cut of new Set([Math.floor(length / 2), Math.floor(length / 4), 1])) {
         if (cut < 1 || cut >= length) continue;
         yield change({ ...clip, last: clip.last - cut });
         yield change({ ...clip, first: clip.first + cut });
      }
   }
}
