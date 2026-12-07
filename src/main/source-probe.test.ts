import { mkdtemp, rm, writeFile, utimes, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { SourceProbe } from "./source-probe";
import { probeSource } from "./media/probe";
import type { ProbedSource } from "./media/probe";

vi.mock("./media/probe", () => ({ probeSource: vi.fn() }));
const folders: string[] = [];
afterEach(async () => {
   vi.resetAllMocks();
   await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});
async function fixture() {
   const folder = await mkdtemp(join(tmpdir(), "attacut-source-probe-"));
   folders.push(folder);
   const path = join(folder, "source.mp4");
   await writeFile(path, "video");
   vi.mocked(probeSource).mockImplementation(
      async (path) =>
         ({
            id: "original",
            url: "media://source/original",
            path,
            streams: [{ index: 0, title: "Original" }],
            chapters: [{ title: "Chapter" }],
         }) as ProbedSource
   );
   return path;
}
it("reprobes changed files even when their size and modified time match", async () => {
   const path = await fixture();
   const probe = new SourceProbe();
   await probe.open(path);
   const before = await stat(path);
   await writeFile(path, "other");
   await utimes(path, before.atime, before.mtime);
   await probe.open(path);
   expect(probeSource).toHaveBeenCalledTimes(2);
   await rm(path);
   await expect(probe.open(path)).rejects.toThrow();
});
