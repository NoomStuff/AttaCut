import { afterEach, describe, expect, it, vi } from "vitest";
import { appendFile, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { SourceFileStatus } from "../shared/media";
import { SnapshotStore } from "./media/snapshot.ts";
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
   const recorded = async (use: (path: string, session: SourceSession, statuses: SourceFileStatus[]) => Promise<void>) => {
      const folder = await mkdtemp(join(tmpdir(), "attacut-original-"));
      const path = join(folder, "recording.mkv");
      const statuses: SourceFileStatus[] = [];
      const session = new SourceSession("unused-waveform-directory", undefined, {
         snapshots: new SnapshotStore(join(folder, "snapshots")),
         onStatus: (status) => statuses.push(status),
      });
      try {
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
         await use(path, session, statuses);
      } finally {
         session.dispose();
         await rm(folder, { recursive: true, force: true });
      }
   };
   it(
      "keeps a readable snapshot and reports the original missing after it is deleted",
      () =>
         recorded(async (path, session, statuses) => {
            const source = (await session.open(path)) as ProbedSource;
            expect(source.media?.kind).toBe("link");
            await rm(path);
            await expect.poll(() => statuses.at(-1), { timeout: 5000 }).toMatchObject({ state: "missing", protected: true });
            expect(await readFile(source.media!.path, "utf8")).toBe("recorded media");
         }),
      20_000
   );
   it("only claims to hold the opened version when the original was swapped, not written into", async () => {
      await recorded(async (path, session, statuses) => {
         await session.open(path);
         await appendFile(path, " and still recording");
         await expect.poll(() => statuses.at(-1), { timeout: 5000 }).toMatchObject({ state: "changed", protected: false });
      });
      await recorded(async (path, session, statuses) => {
         await session.open(path);
         await writeFile(`${path}.new`, "a different recording");
         await rename(`${path}.new`, path);
         await expect.poll(() => statuses.at(-1), { timeout: 5000 }).toMatchObject({ state: "changed", protected: true });
      });
   }, 20_000);
});
