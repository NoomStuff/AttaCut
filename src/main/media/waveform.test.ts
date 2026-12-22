import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { waveformResolution } from "../../shared/media";
import { mediaCore } from "./core";
import type { ProbedSource } from "./probe";
import { extractWaveform, type WaveformChunk } from "./waveform";

let folder: string;
beforeEach(async () => {
   folder = await mkdtemp(join(tmpdir(), "attacut-waveform-"));
});
afterEach(async () => {
   vi.restoreAllMocks();
   await rm(folder, { recursive: true, force: true });
});

test("a stored waveform arrives in whole buckets that rebuild the decoded one", async () => {
   const duration = 90;
   const total = Math.ceil(duration * waveformResolution(duration));
   const decoded = Buffer.from(Array.from({ length: total * 3 }, (_, index) => index % 251));
   const call = vi.spyOn(mediaCore, "call").mockImplementation((_command, _params, options) => {
      options?.onChunk?.({ meta: { offset: 0 }, data: decoded });
      return Promise.resolve({} as never);
   });
   const source = { path: join(folder, "video.mp4"), size: 1, modified: 1, duration, startOffset: 0, streams: [{ index: 1, type: "audio" }] };
   const read = async () => {
      const chunks: WaveformChunk[] = [];
      await extractWaveform(source as unknown as ProbedSource, [1], undefined, (chunk) => chunks.push(chunk), folder);
      return chunks;
   };

   await read();
   const stored = await read();

   expect(call).toHaveBeenCalledOnce();
   expect(stored.length).toBeGreaterThan(1);
   let next = 0;
   for (const { offset, peaks, stored: fromDisk } of stored) {
      expect(fromDisk).toBe(true);
      expect(offset).toBe(next);
      expect(peaks.length % 3).toBe(0);
      next = offset + peaks.length / 3;
   }
   expect(next).toBe(total);
   expect(Buffer.concat(stored.map(({ peaks }) => peaks)).equals(decoded)).toBe(true);
});
