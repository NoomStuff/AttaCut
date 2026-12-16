import { secondsAt, type DetectedRange } from "../../shared/media";
import type { ProbedSource } from "./probe";
import { frameIndex, readPath } from "./probe";
import { mediaCore } from "./core";

type Event = [kind: string, value: number];
const rangeLimit = 10_000;

async function detect(source: ProbedSource, args: Record<string, unknown>, signal: AbortSignal): Promise<Event[]> {
   const result = await mediaCore.call<{ events: Event[]; truncated?: boolean }>("detect", { path: readPath(source), ...args }, { signal });
   return result.events;
}

function pushRange(ranges: DetectedRange[], start: number, end: number, duration: number): void {
   const from = Math.max(0, start);
   const to = Math.min(end, duration);
   if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return;
   const last = ranges.at(-1);
   if (last && from <= last.end) {
      last.end = Math.max(last.end, to);
      return;
   }
   if (ranges.length >= rangeLimit) throw new Error("Too many parts found. Raise the minimum length and scan again.");
   ranges.push({ start: from, end: to });
}

/** Scene cuts on source frame times. Pictures are compared small; every frame is decoded. */
export async function detectSceneCuts(source: ProbedSource, threshold: number, signal: AbortSignal): Promise<number[]> {
   const events = await detect(source, { kind: "scenes", threshold }, signal);
   const cuts: number[] = [];
   for (const [, pts] of events) {
      const time = secondsAt(source.clock, pts - source.clock.origin);
      if (time <= 0 || time >= source.duration || time <= (cuts.at(-1) ?? -Infinity)) continue;
      if (cuts.length >= 10_000) throw new Error("Too many scene cuts. Lower the sensitivity and scan again.");
      cuts.push(time);
   }
   return cuts;
}

/** Silent stretches of one audio track, at least `minimum` seconds long, where every channel is quieter than `noise` dB. */
export async function detectSilence(source: ProbedSource, audioIndex: number, noise: number, minimum: number, signal: AbortSignal): Promise<DetectedRange[]> {
   if (!source.streams.some((item) => item.index === audioIndex && item.type === "audio")) throw new Error("This video has no audio to scan.");
   const ranges: DetectedRange[] = [];
   let start: number | null = null;
   for (const [kind, seconds] of await detect(source, { kind: "silence", track: audioIndex, noise, minimum }, signal)) {
      if (kind === "start") start = seconds;
      else if (start !== null) {
         pushRange(ranges, start, seconds, source.duration);
         start = null;
      }
   }
   // Silence that runs to the end of the file never reports an end.
   if (start !== null) pushRange(ranges, start, source.duration, source.duration);
   return ranges;
}

/** Black stretches of the primary video, at least `minimum` seconds long, on source frame times. */
export async function detectBlack(source: ProbedSource, minimum: number, signal: AbortSignal): Promise<DetectedRange[]> {
   const [events, index] = await Promise.all([detect(source, { kind: "black" }, signal), frameIndex(source, signal)]);
   const first = index.frames[0];
   const ranges: DetectedRange[] = [];
   let start: number | null = null;
   const close = (end: number) => {
      if (start !== null && end - start >= minimum - 0.000001) pushRange(ranges, start, end, source.duration);
      start = null;
   };
   for (const [kind, pts] of events) {
      const ticks = pts - source.clock.origin;
      const time = secondsAt(source.clock, ticks);
      // Black from the first picture covers everything before it too.
      if (kind === "start") start ??= ticks === first ? 0 : time;
      else close(time);
   }
   close(source.duration);
   return ranges;
}
