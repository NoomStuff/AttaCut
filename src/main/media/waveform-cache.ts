import { createHash, randomUUID } from "node:crypto";
import { pathKey } from "../files";
import { mkdir, open, readdir, rename, rm, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import type { ProbedSource } from "./probe.ts";
import { waveformResolution } from "../../shared/media.ts";
import type { WaveformChunk, WaveformResult } from "./waveform-decode.ts";

const cacheBytes = 128 * 1024 * 1024;
const maxFileBytes = 24_000_000;
const headerBytes = 16;
const magic = Buffer.from("ATWAVE03");
const partMagic = Buffer.from("ATWAVP03");

export function waveformCacheKey(source: ProbedSource, tracks: number[], preview?: { path: string; size: number; mtimeMs: number }): string {
   return createHash("sha256")
      .update(
         JSON.stringify([
            4,
            pathKey(source.path),
            source.fileIdentity,
            source.size,
            source.modified,
            source.duration,
            source.startOffset,
            [...tracks].sort((a, b) => a - b),
            waveformResolution(source.duration),
            preview,
         ])
      )
      .digest("hex");
}

/** Cache failures leave the optional waveform usable. Only completed files become hits. */
export async function pruneWaveforms(folder: string, budget = cacheBytes, startup = false): Promise<void> {
   const names = await readdir(folder).catch(() => []);
   if (startup)
      for (const name of names.filter((name) => /^[a-f0-9]{64}\.[a-f0-9-]{36}\.tmp$/.test(name)))
         await rm(join(folder, name), { force: true }).catch(() => undefined);
   const files = (
      await Promise.all(
         names
            .filter((name) => /^[a-f0-9]{64}\.(wave|part)$/.test(name))
            .map(async (name) => {
               const path = join(folder, name);
               const info = await stat(path).catch(() => null);
               return info ? { path, size: info.size, mtime: info.mtimeMs } : null;
            })
      )
   )
      .filter((file) => file !== null)
      .sort((a, b) => b.mtime - a.mtime);
   let used = 0;
   for (const file of files) {
      if (file.size > maxFileBytes + headerBytes || used + file.size > budget) await rm(file.path, { force: true }).catch(() => undefined);
      else used += file.size;
   }
}

/**
 * Streams a stored waveform, or decodes one and stores it. A decode that stops early keeps
 * what it finished in a part file, so the next visit shows that at once and decodes the rest.
 * Chunks read from disk are marked `stored`.
 */
export async function cachedWaveform(
   folder: string,
   key: string,
   rate: number,
   duration: number,
   signal: AbortSignal | undefined,
   consume: (chunk: WaveformChunk) => Promise<void>,
   decode: (consume: (chunk: WaveformChunk) => Promise<void>, start: number) => Promise<WaveformResult | null>,
   onHit?: () => void
): Promise<WaveformResult | null> {
   const total = Math.ceil(duration * rate);
   const path = join(folder, `${key}.wave`);
   const partPath = join(folder, `${key}.part`);
   const stored = await readStored(path, magic, rate, total, signal, consume, onHit);
   if (stored) return stored;
   signal?.throwIfAborted();
   await mkdir(folder, { recursive: true }).catch(() => undefined);
   const temporary = join(folder, `${key}.${randomUUID()}.tmp`);
   let writer = await open(temporary, "wx").catch(() => null);
   if (writer) {
      try {
         await writer.writeFile(Buffer.alloc(headerBytes));
      } catch {
         await writer.close().catch(() => undefined);
         writer = null;
      }
   }
   let bytes = 0;
   const keep = async (chunk: WaveformChunk) => {
      bytes += chunk.peaks.byteLength;
      if (bytes > maxFileBytes) throw new Error("Waveform exceeded its cache budget");
      if (writer) {
         try {
            await writer.writeFile(chunk.peaks);
         } catch {
            await writer.close().catch(() => undefined);
            writer = null;
         }
      }
   };
   const header = (kind: Buffer, buckets: number) => {
      const value = Buffer.alloc(headerBytes);
      kind.copy(value);
      value.writeUInt32LE(rate, 8);
      value.writeUInt32LE(buckets, 12);
      return value;
   };
   let start = 0;
   let existing = 0;
   let finished = false;
   try {
      // A part file left by an earlier visit carries on where that one stopped.
      const resumed = await readStored(
         partPath,
         partMagic,
         rate,
         total,
         signal,
         async (chunk) => {
            await keep(chunk);
            await consume(chunk);
         },
         (buckets) => {
            existing = buckets;
         }
      ).catch((error: unknown) => {
         signal?.throwIfAborted();
         throw error;
      });
      if (resumed) start = resumed.buckets;
      const result =
         start >= total
            ? { rate, buckets: 0 }
            : await decode(async (chunk) => {
                 signal?.throwIfAborted();
                 await keep(chunk);
                 await consume(chunk);
              }, start);
      signal?.throwIfAborted();
      if (!result) return null;
      const buckets = start + result.buckets;
      finished = true;
      if (writer && buckets === total && bytes === total * 3) {
         try {
            await writer.write(header(magic, total), 0, headerBytes, 0);
            await writer.close();
            writer = null;
            await rename(temporary, path);
            await rm(partPath, { force: true }).catch(() => undefined);
            await pruneWaveforms(folder);
         } catch {
            /* Cache storage must not turn a successful waveform into a failure. */
         }
      }
      return { rate, buckets };
   } finally {
      if (!finished && writer && bytes >= 3 && bytes % 3 === 0 && bytes / 3 > existing) {
         try {
            await writer.write(header(partMagic, bytes / 3), 0, headerBytes, 0);
            await writer.close();
            writer = null;
            await rename(temporary, partPath);
         } catch {
            /* A lost part only costs decoding it again. */
         }
      }
      await writer?.close().catch(() => undefined);
      await rm(temporary, { force: true }).catch(() => undefined);
   }
}

/** Streams a stored file's peaks. Null when it is missing or doesn't match this waveform. */
async function readStored(
   path: string,
   kind: Buffer,
   rate: number,
   total: number,
   signal: AbortSignal | undefined,
   consume: (chunk: WaveformChunk) => Promise<void>,
   onHit?: (buckets: number) => void
): Promise<WaveformResult | null> {
   const reader = await open(path, "r").catch(() => null);
   if (!reader) return null;
   try {
      const info = await reader.stat();
      const header = Buffer.alloc(headerBytes);
      await reader.read(header, 0, header.length, 0);
      const buckets = header.readUInt32LE(12);
      const complete = kind === magic;
      if (
         !header.subarray(0, 8).equals(kind) ||
         header.readUInt32LE(8) !== rate ||
         (complete ? buckets !== total : buckets < 1 || buckets > total) ||
         info.size !== headerBytes + buckets * 3 ||
         buckets * 3 > maxFileBytes
      ) {
         if (!complete) await rm(path, { force: true }).catch(() => undefined);
         return null;
      }
      onHit?.(buckets);
      let offset = 0;
      while (offset < buckets) {
         signal?.throwIfAborted();
         const peaks = Buffer.alloc(Math.min(65535, (buckets - offset) * 3));
         const { bytesRead } = await reader.read(peaks, 0, peaks.length, headerBytes + offset * 3);
         if (bytesRead !== peaks.length) throw new Error("Incomplete waveform cache");
         await consume({ offset, peaks, rate, stored: true });
         offset += peaks.length / 3;
      }
      await utimes(path, new Date(), new Date()).catch(() => undefined);
      return { rate, buckets };
   } finally {
      await reader.close();
   }
}
