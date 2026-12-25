import { resolveFrameTime } from "../../../shared/frames";
import { secondsAt } from "../../../shared/media";
import type { MediaSource } from "../../../shared/types";

export interface SourceFrames {
   /** Every frame start in source seconds, ascending. */
   frames: Float64Array;
   keys: Float64Array;
}

/** A long recording can take many seconds to list its frames. Past this, navigation goes by time. */
export const frameLookupMs = 100;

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

/**
 * Where a step from the frame at `from` lands. Until the frames are listed, `step` seconds per frame tells: the result is
 * then inside the neighboring frame and closest to its start, so a seek lands on it whether it goes by time or by frame.
 */
export function neighborTime(source: MediaSource, from: number, direction: -1 | 1, step: number): Promise<number> {
   return new Promise((resolve, reject) => {
      setTimeout(() => resolve(Math.max(0, Math.min(from + direction * step + step / 4, source.duration))), frameLookupMs);
      frameTime(source, from, direction).then(resolve, reject);
   });
}

export async function frameTimes(source: MediaSource, times: readonly number[]): Promise<number[]> {
   const { frames } = await sourceFrames(source);
   return times.map((time) => resolveFrameTime(frames, time, source.duration));
}
