import { afterEach, describe, expect, it, vi } from "vitest";
import { SourceSession } from "./source-session.ts";
import { frameIndex, probeSource } from "./media/probe.ts";
import { detectSilence } from "./media/scenes";
import type { ProbedSource } from "./media/probe.ts";
vi.mock("./media/probe.ts", () => ({
   setSourceLifetime: vi.fn(),
   probeSource: vi.fn(
      async (path: string) => ({ id: path, path, duration: 36000, extension: ".mkv", clock: { num: 1, den: 1000, origin: 0 } }) as ProbedSource
   ),
   frameIndex: vi.fn(async () => ({ frames: new Float64Array(0), keys: new Float64Array(0) })),
   readPath: vi.fn((source: ProbedSource) => source.path),
}));
vi.mock("./source-probe", () => ({
   SourceProbe: class {
      cancelPrefetch() {}
      open(path: string, signal?: AbortSignal) {
         return probeSource(path, signal);
      }
   },
}));
vi.mock("./media/scrub-audio.ts", () => ({
   scrubChunkSeconds: 5,
   extractScrubPcm: vi.fn(async () => ({ start: 0, sampleRate: 48000, channels: 2, pcm: new ArrayBuffer(4) })),
}));
vi.mock("./media/waveform.ts", () => ({ extractWaveform: vi.fn(async () => ({ rate: 1000, buckets: 1 })) }));
vi.mock("./media/scenes", () => ({ detectSceneCuts: vi.fn(async () => []), detectSilence: vi.fn(async () => []), detectBlack: vi.fn(async () => []) }));
afterEach(() => vi.clearAllMocks());
describe("source lifetime", () => {
   it("snaps removal ranges to the nearest source frames and covers the lead-in", async () => {
      vi.mocked(detectSilence).mockResolvedValueOnce([
         { start: 0.03, end: 0.51 },
         { start: 1.01, end: 1.02 },
         { start: 2.13, end: 2.51 },
         { start: 2.51, end: 36000 },
      ]);
      const session = new SourceSession("unused-waveform-directory");
      await session.open("a");
      vi.mocked(frameIndex).mockResolvedValueOnce({ frames: Float64Array.from({ length: 100 }, (_, i) => 40 + i * 40), keys: new Float64Array(0) });
      const ranges = await session.detectRanges("a", "silence", { kind: "silence", audioIndex: 1, noise: -40, minimum: 0.5 });
      expect(ranges.map(({ start, end }) => [Number(start.toFixed(6)), Number(end.toFixed(6))])).toEqual([
         [0, 0.52],
         [2.12, 36000],
      ]);
      session.dispose();
   });
});

describe("original file", () => {
   it("keeps a readable snapshot and reports the original missing after it is deleted", async () => {
      const { mkdtemp, rm, stat, writeFile, readFile } = await import("node:fs/promises");
      const { tmpdir } = await import("node:os");
      const { basename, dirname, join } = await import("node:path");
      const { SnapshotStore } = await import("./media/snapshot.ts");
      const folder = await mkdtemp(join(tmpdir(), "attacut-original-"));
      try {
         const path = join(folder, "recording.mkv");
         await writeFile(path, "recorded media");
         vi.mocked(probeSource).mockImplementationOnce(async (file: string) => {
            const info = await stat(file);
            return {
               id: "recording",
               path: file,
               name: basename(file),
               directory: dirname(file),
               duration: 10,
               extension: ".mkv",
               size: info.size,
               modified: info.mtimeMs,
               fileIdentity: { device: info.dev, inode: info.ino },
            } as ProbedSource;
         });
         const statuses: { state: string; name: string; protected: boolean }[] = [];
         const session = new SourceSession("unused-waveform-directory", undefined, {
            snapshots: new SnapshotStore(join(folder, "snapshots")),
            onStatus: (status) => statuses.push(status),
         });
         const source = (await session.open(path)) as ProbedSource;
         expect(source.media?.kind).toBe("link");
         await rm(path);
         await expect.poll(() => statuses.at(-1)?.state, { timeout: 5000 }).toBe("missing");
         expect(await readFile(source.media!.path, "utf8")).toBe("recorded media");
         session.dispose();
      } finally {
         await rm(folder, { recursive: true, force: true });
      }
   }, 20_000);
});
