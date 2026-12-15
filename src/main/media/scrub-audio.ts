import type { ProbedSource } from "./probe.ts";
import { readPath } from "./probe.ts";
import { mediaCore } from "./core.ts";
import { scrubChunkSeconds, audioStreams, type ScrubAudio } from "../../shared/media";
export { scrubChunkSeconds } from "../../shared/media";

const sampleRate = 48000;
const channels = 2;

/** A few seconds of the selected tracks' mix as 16-bit stereo, aligned to the source clock. */
export async function extractScrubPcm(source: ProbedSource, streamIndices: number[], signal?: AbortSignal, start = 0): Promise<ScrubAudio | null> {
   const available = new Set(audioStreams(source).map((stream) => stream.index));
   if (!streamIndices.length || streamIndices.some((index) => !available.has(index))) return null;
   const duration = Math.min(scrubChunkSeconds, source.duration - start);
   if (duration <= 0) return null;
   const pcm = new Uint8Array(Math.round(duration * sampleRate) * channels * 2);
   let size = 0;
   await mediaCore.call(
      "pcm",
      { path: readPath(source), tracks: streamIndices, seconds: start, length: duration, rate: sampleRate, layout: "stereo", sampleFormat: "s16" },
      {
         signal,
         onChunk: ({ data }) => {
            const take = Math.min(data.length, pcm.length - size);
            pcm.set(data.subarray(0, take), size);
            size += take;
         },
      }
   );
   return { sampleRate, channels, pcm: pcm.buffer.slice(0, size), start };
}
