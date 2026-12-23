import { cachePath, readCached, writeCached } from "./cache";
import { audioStreams, waveformResolution } from "../../shared/media.ts";
import type { ProbedSource } from "./probe.ts";
import { readPath } from "./probe.ts";
import { mediaCore } from "./core.ts";
import { recordDiagnostic } from "../diagnostics";

export interface WaveformChunk {
   offset: number;
   peaks: Uint8Array;
   rate: number;
   /** Ahead of the contiguous edge: drawn where it lands rather than revealed in order. */
   priority?: boolean;
   /** Read from the disk cache rather than decoded, so it can show at once. */
   stored?: boolean;
}
export interface WaveformResult {
   rate: number;
   buckets: number;
}

const headerBytes = 16;
const magic = Buffer.from("ATWAVE04");
const deliveryBuckets = 20_000;

async function readStored(path: string, rate: number, total: number): Promise<Buffer | null> {
   const data = await readCached(path);
   if (!data || data.length !== headerBytes + total * 3) return null;
   if (!data.subarray(0, 8).equals(magic) || data.readUInt32LE(8) !== rate || data.readUInt32LE(12) !== total) return null;
   return data.subarray(headerBytes);
}

/**
 * Min/max/RMS peaks of the selected tracks' mix, three bytes per bucket. The engine decodes parts
 * of a long recording in parallel; parts ahead of the contiguous edge arrive as priority chunks.
 */
export async function extractWaveform(
   source: ProbedSource,
   tracks: number[],
   signal: AbortSignal | undefined,
   onChunk: (chunk: WaveformChunk) => void,
   folder: string
): Promise<WaveformResult | null> {
   const audio = new Set(audioStreams(source).map((stream) => stream.index));
   if (!tracks.length || new Set(tracks).size !== tracks.length || tracks.some((index) => !audio.has(index))) return null;
   const rate = waveformResolution(source.duration);
   if (!rate) return null;
   const total = Math.ceil(source.duration * rate);
   const path = cachePath(folder, source, "wave", [6, [...tracks].sort((a, b) => a - b), rate]);
   const stored = await readStored(path, rate, total);
   if (stored) {
      for (let offset = 0; offset < total; offset += deliveryBuckets) {
         signal?.throwIfAborted();
         const end = Math.min(total, offset + deliveryBuckets);
         onChunk({ offset, peaks: stored.subarray(offset * 3, end * 3), rate, stored: true });
      }
      return { rate, buckets: total };
   }
   const started = performance.now();
   const peaks = Buffer.alloc(total * 3);
   const filled = new Uint8Array(total);
   let edge = 0;
   let first = true;
   await mediaCore.call(
      "waveform",
      { path: readPath(source), tracks, rate, first: 0, last: total },
      {
         signal,
         onChunk: ({ meta, data }) => {
            const offset = (meta as { offset: number }).offset;
            const count = Math.min(data.length / 3, total - offset);
            if (!Number.isInteger(offset) || offset < 0 || count <= 0) return;
            if (first) {
               first = false;
               recordDiagnostic("waveform:first-chunk", performance.now() - started);
            }
            data.copy(peaks, offset * 3, 0, count * 3);
            filled.fill(1, offset, offset + count);
            if (offset > edge) {
               onChunk({ offset, peaks: Uint8Array.prototype.slice.call(data, 0, count * 3), rate, priority: true });
               return;
            }
            const from = edge;
            while (edge < total && filled[edge]) edge++;
            if (edge > from) onChunk({ offset: from, peaks: peaks.subarray(from * 3, edge * 3).slice(), rate });
         },
      }
   );
   signal?.throwIfAborted();
   recordDiagnostic("waveform:decode", performance.now() - started);
   if (edge !== total) return { rate, buckets: edge };
   const header = Buffer.alloc(headerBytes);
   magic.copy(header);
   header.writeUInt32LE(rate, 8);
   header.writeUInt32LE(total, 12);
   await writeCached(folder, path, [header, peaks]);
   return { rate, buckets: total };
}
