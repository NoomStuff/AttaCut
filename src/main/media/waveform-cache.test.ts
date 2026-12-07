import { afterEach, expect, it } from "vitest";
import { mkdtemp, readdir, rm, writeFile, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pruneWaveforms, waveformCacheKey } from "./waveform-cache";
import type { ProbedSource } from "./probe";
const folders: string[] = [];
async function folder() {
   const path = await mkdtemp(join(tmpdir(), "attacut-wave-"));
   folders.push(path);
   return path;
}
afterEach(async () => {
   await Promise.all(folders.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
const source = { path: "recording.mp4", size: 100, modified: 123, duration: 1, startOffset: 0, fileIdentity: { device: 1, inode: 2 } } as ProbedSource;
const key = waveformCacheKey(source, [1]);

it("prunes by bytes and clears only its own interrupted files on startup", async () => {
   const path = await folder();
   const a = join(path, `${"a".repeat(64)}.wave`),
      b = join(path, `${"b".repeat(64)}.wave`);
   await writeFile(a, Buffer.alloc(30));
   await writeFile(b, Buffer.alloc(30));
   await utimes(a, 1, 1);
   const temporary = `${key}.12345678-1234-1234-1234-123456789abc.tmp`;
   await writeFile(join(path, temporary), "partial");
   await writeFile(join(path, "unrelated.txt"), "keep");
   await pruneWaveforms(path, 40, true);
   expect((await readdir(path)).sort()).toEqual([`${"b".repeat(64)}.wave`, "unrelated.txt"]);
});
