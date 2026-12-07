import type { ProbedSource } from "./probe.ts";
import { readPath } from "./probe.ts";
import { runMedia } from "./process.ts";
import { scrubChunkSeconds, audioStreams, type ScrubAudio } from "../../shared/media";
import { alignedAudioFilters } from "./audio-filter.ts";
export { scrubChunkSeconds } from "../../shared/media";

const sampleRate = 48000;
const channels = 2;

export async function extractScrubPcm(source: ProbedSource, streamIndices: number[], signal?: AbortSignal, start = 0): Promise<ScrubAudio | null> {
   const available = new Set(audioStreams(source).map((stream) => stream.index));
   if (!streamIndices.length || streamIndices.some((index) => !available.has(index))) return null;
   const duration = Math.min(scrubChunkSeconds, source.duration - start);
   if (duration <= 0) return null;
   const layout = source.streams
      .filter((stream) => streamIndices.includes(stream.index))
      .sort((a, b) => (b.channels ?? 0) - (a.channels ?? 0))[0]?.channelLayout;
   const chunks: Buffer[] = [];
   let size = 0;
   await runMedia(
      "ffmpeg",
      [
         "-hide_banner",
         "-loglevel",
         "error",
         "-nostdin",
         "-threads",
         "1",
         "-ss",
         String(start),
         "-i",
         readPath(source),
         "-t",
         String(duration),
         "-vn",
         ...alignedAudioFilters(
            streamIndices.map((index) => `0:${index}`),
            sampleRate,
            layout,
            duration
         ),
         "-ac",
         String(channels),
         "-ar",
         String(sampleRate),
         "-f",
         "s16le",
         "-",
      ],
      {
         signal,
         onBytes: (chunk) => {
            size += chunk.length;
            if (size > sampleRate * channels * 2 * scrubChunkSeconds + 4096) throw new Error("Scrub audio exceeded its memory budget.");
            chunks.push(chunk);
         },
      }
   );
   const pcm = new Uint8Array(size);
   let offset = 0;
   for (const chunk of chunks) {
      pcm.set(chunk, offset);
      offset += chunk.length;
   }
   return { sampleRate, channels, pcm: pcm.buffer, start };
}
