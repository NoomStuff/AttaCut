import { secondsAt, type DetectedRange } from "../../shared/media";
import type { ProbedSource } from "./probe";
import { frameIndex, readPath } from "./probe";
import { mediaCore } from "./core";
import { sharedTask, type SharedTask } from "./shared-work";

/** One decode of a source, kept so that new settings only filter it again. */
type Scan = SharedTask<{ data: Buffer; result: unknown }>;
const scans = new WeakMap<ProbedSource, Map<string, Scan>>();
const rangeLimit = 10_000;

/** Written by detect.c. */
const videoEvent = { cut: 0, blackStart: 1, blackEnd: 2 };

function scan(source: ProbedSource, args: { kind: "video" } | { kind: "silence"; track: number }, signal: AbortSignal) {
   let known = scans.get(source);
   if (!known) scans.set(source, (known = new Map()));
   const key = JSON.stringify(args);
   let task = known.get(key);
   if (!task || task.failed) {
      task = sharedTask(async (signal) => {
         const parts: Buffer[] = [];
         const result = await mediaCore.call<unknown>("detect", { path: readPath(source), ...args }, { signal, onChunk: ({ data }) => parts.push(data) });
         return { data: Buffer.concat(parts), result };
      });
      known.set(key, task);
   }
   return task.join(signal);
}

async function videoEvents(source: ProbedSource, signal: AbortSignal): Promise<{ kind: number; ticks: number; score: number }[]> {
   const { data } = await scan(source, { kind: "video" }, signal);
   return Array.from({ length: data.length / 24 }, (_, index) => ({
      kind: data.readDoubleLE(index * 24),
      ticks: data.readDoubleLE(index * 24 + 8) - source.clock.origin,
      score: data.readDoubleLE(index * 24 + 16),
   }));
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
   const cuts: number[] = [];
   for (const { kind, ticks, score } of await videoEvents(source, signal)) {
      const time = secondsAt(source.clock, ticks);
      if (kind !== videoEvent.cut || score < threshold || time <= 0 || time >= source.duration || time <= (cuts.at(-1) ?? -Infinity)) continue;
      if (cuts.length >= rangeLimit) throw new Error("Too many scene cuts. Lower the sensitivity and scan again.");
      cuts.push(time);
   }
   return cuts;
}

/** Silent stretches of one audio track, at least `minimum` seconds long, where every channel is quieter than `noise` dB. */
export async function detectSilence(source: ProbedSource, audioIndex: number, noise: number, minimum: number, signal: AbortSignal): Promise<DetectedRange[]> {
   if (!source.streams.some((item) => item.index === audioIndex && item.type === "audio")) throw new Error("This video has no audio to scan.");
   const { data, result } = await scan(source, { kind: "silence", track: audioIndex }, signal);
   const { blockSeconds, seconds } = result as { blockSeconds: number; seconds: number };
   const level = 10 ** (noise / 20);
   const blocks = data.length / 4;
   const ranges: DetectedRange[] = [];
   let start = -1;
   for (let block = 0; block <= blocks; block++) {
      const quiet = block < blocks && data.readFloatLE(block * 4) < level;
      if (quiet && start < 0) start = block;
      if (quiet || start < 0) continue;
      const from = start * blockSeconds;
      const to = Math.min(block * blockSeconds, seconds);
      // Silence at the end of the track lasts to the end of the video.
      if (to - from >= minimum) pushRange(ranges, from, block === blocks ? source.duration : to, source.duration);
      start = -1;
   }
   return ranges;
}

/** Black stretches of the primary video, at least `minimum` seconds long, on source frame times. */
export async function detectBlack(source: ProbedSource, minimum: number, signal: AbortSignal): Promise<DetectedRange[]> {
   const { frames } = await frameIndex(source, signal);
   const ranges: DetectedRange[] = [];
   let start: number | null = null;
   const close = (end: number) => {
      if (start !== null && end - start >= minimum - 0.000001) pushRange(ranges, start, end, source.duration);
      start = null;
   };
   for (const { kind, ticks } of await videoEvents(source, signal)) {
      const time = secondsAt(source.clock, ticks);
      // Black from the first picture covers everything before it too.
      if (kind === videoEvent.blackStart) start ??= ticks === frames[0] ? 0 : time;
      else if (kind === videoEvent.blackEnd) close(time);
   }
   close(source.duration);
   return ranges;
}
