import { resolveFrameTime } from "../../../shared/frames";
import { secondsAt } from "../../../shared/media";
import type { MediaSource } from "../../../shared/types";

export interface SourceFrames {
   /** Every frame start in source seconds, ascending. */
   frames: Float64Array;
   keys: Float64Array;
}

/** The open source's frame index, read once and resolved locally, so stepping and snapping need no round trip. */
let current: { id: string; frames: Promise<SourceFrames> } | null = null;

export function sourceFrames(source: MediaSource): Promise<SourceFrames> {
   if (current?.id !== source.id) {
      const frames = window.desktop.frames(source.id).then(({ frames, keys }) => ({
         frames: frames.map((ticks) => secondsAt(source.clock, ticks)),
         keys: keys.map((ticks) => secondsAt(source.clock, ticks)),
      }));
      // A failed read retries on the next request.
      frames.catch(() => {
         if (current?.frames === frames) current = null;
      });
      current = { id: source.id, frames };
   }
   return current.frames;
}

/** The source frame nearest `time`, or the one before or after it. */
export async function frameTime(source: MediaSource, time: number, direction: -1 | 0 | 1 = 0): Promise<number> {
   const { frames } = await sourceFrames(source);
   return resolveFrameTime(frames, time, source.duration, direction);
}

export async function frameTimes(source: MediaSource, times: readonly number[]): Promise<number[]> {
   const { frames } = await sourceFrames(source);
   return times.map((time) => resolveFrameTime(frames, time, source.duration));
}
