import { afterEach, describe, expect, it, vi } from "vitest";
import { link, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ExportService } from "./exports.ts";
import { publishOutput } from "./media/publish.ts";
import { analyzeCut, exportCuts, makeCuts } from "./media/cut.ts";
import type { ProbedSource } from "./media/probe.ts";
import type { Clip } from "../shared/types.ts";

vi.mock("./media/cut.ts", () => ({
   analyzeCut: vi.fn(async (_source: unknown, clip: Clip) => ({
      clip,
      method: "copy",
      encodedSeconds: 0,
      message: "",
      spans: [],
      range: { start: 0, end: 0 },
   })),
   exportCuts: vi.fn(async (source: ProbedSource, _cuts: unknown, destination: string, options: { overwrite: boolean; replaceSource: boolean }) => {
      const temporary = `${destination}.tmp`;
      await writeFile(temporary, "new export");
      await publishOutput(temporary, destination, options.overwrite, source.path, options.replaceSource);
   }),
   makeCuts: vi.fn(async (_source: unknown, _cuts: unknown, target: { directory: string }, _options: unknown, finish: (output: string) => Promise<void>) => {
      const folder = join(target.directory, ".attacut-work");
      await mkdir(folder);
      try {
         await writeFile(join(folder, "output"), "early export");
         await finish(join(folder, "output"));
      } finally {
         await rm(folder, { recursive: true, force: true });
      }
   }),
   publishCuts: vi.fn(async (source: ProbedSource, output: string, destination: string, options: { overwrite: boolean; replaceSource: boolean }) =>
      publishOutput(output, destination, options.overwrite, source.path, options.replaceSource)
   ),
}));

const folders: string[] = [];
afterEach(async () => {
   vi.clearAllMocks();
   for (const folder of folders.splice(0)) {
      if (dirname(folder) !== resolve(tmpdir())) throw new Error("Unexpected test folder.");
      await rm(folder, { recursive: true, force: true });
   }
});
async function fixture() {
   const directory = await mkdtemp(join(tmpdir(), "attacut-export-test-"));
   folders.push(directory);
   const path = join(directory, "source.mp4");
   await writeFile(path, "original");
   const source = { id: "source", path, extension: ".mp4", exportExtension: ".mp4", duration: 10, streams: [] } as unknown as ProbedSource;
   const request = { sourceId: source.id, directory, items: [{ name: "clip", clip: { id: "a", color: 0, start: 0, end: 10 } }] };
   return { directory, source, request, service: new ExportService(() => {}) };
}

describe("continuous combined ranges", () => {
   it("analyzes and exports a chain of adjacent clips as one range without changing the clips", async () => {
      const { source, request, service } = await fixture();
      const items = [
         { name: "last", clip: { id: "c", color: 2, start: 7.3, end: 10 } },
         { name: "first", clip: { id: "a", color: 0, start: 0, end: 2.1 } },
         { name: "middle", clip: { id: "b", color: 1, start: 2.1, end: 7.3 } },
      ];
      const original = structuredClone(items);
      const combined = { ...request, mode: "combined" as const, name: "joined", items };
      const reports = await service.inspect(source, combined);
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({ clip: { start: 0, end: 10 }, encodedSeconds: 0 });
      const plan = await service.plan(source, combined);
      expect(analyzeCut).toHaveBeenCalledTimes(1);
      expect(plan.items[0]).toMatchObject({ duration: 10, encodedSeconds: 0 });
      service.start(plan.id);
      await service.waitForIdle();
      expect(service.current?.items[0]?.status).toBe("completed");
      expect(exportCuts).toHaveBeenCalledWith(
         source,
         [expect.objectContaining({ clip: expect.objectContaining({ start: 0, end: 10 }) })],
         expect.any(String),
         expect.any(Object)
      );
      expect(items).toEqual(original);
   });
});

describe("export destination confirmation", () => {
   it.each(["bad:name", "a/b", "CON", " . ", "a".repeat(252)])("rejects invalid output names at the backend: %s", async (name) => {
      const { source, request, service } = await fixture();
      await expect(service.plan(source, { ...request, mode: "combined", name })).rejects.toThrow(/file name/i);
      await expect(service.plan(source, { ...request, mode: "separate", items: [{ ...request.items[0]!, name }] })).rejects.toThrow(/file name/i);
      expect(exportCuts).not.toHaveBeenCalled();
   });
   it("requires explicit consent for substantial encoding and declared media loss", async () => {
      const { source, request, service } = await fixture();
      vi.mocked(analyzeCut).mockResolvedValueOnce({
         execution: "trim",
         clip: request.items[0]!.clip,
         method: "boundary",
         encodedSeconds: 20,
         message: "Re-encoded",
         spans: [],
         range: { start: 0, end: 0 },
         changes: ["Telemetry is left out."],
      });
      const plan = await service.plan(source, request);
      expect(() => service.start(plan.id)).toThrow("Confirm the changes");
      expect(() => service.start(plan.id, { mediaChanges: true })).toThrow("Confirm re-encoding");
      service.start(plan.id, { mediaChanges: true, substantialEncoding: true });
      await service.waitForIdle();
      expect(service.current?.items[0]?.status).toBe("completed");
   });
   it("keeps the requested filename and existing content until replacement is approved", async () => {
      const { directory, source, request, service } = await fixture();
      const output = join(directory, "clip.mp4");
      await writeFile(output, "old export");
      const plan = await service.plan(source, request);
      expect(plan.existingPaths).toEqual([output]);
      expect(plan.items[0]?.outputPath).toBe(output);
      expect(() => service.start(plan.id)).toThrow("Confirm replacing");
      expect(await readFile(output, "utf8")).toBe("old export");
      service.start(plan.id, { overwrite: true });
      await service.waitForIdle();
      expect(await readFile(output, "utf8")).toBe("new export");
      expect(await readFile(source.path, "utf8")).toBe("original");
   });
   it("does not replace a file that appeared after planning", async () => {
      const { source, request, service } = await fixture();
      const plan = await service.plan(source, request);
      const output = plan.items[0]!.outputPath;
      await writeFile(output, "arrived later");
      service.start(plan.id, { overwrite: true });
      await service.waitForIdle();
      expect(service.current?.items[0]?.status).toBe("failed");
      expect(await readFile(output, "utf8")).toBe("arrived later");
   });
   it("requires separate approval before replacing the source video", async () => {
      const { source, request, service } = await fixture();
      const plan = await service.plan(source, { ...request, mode: "combined", name: "source" });
      expect(plan.sourcePath).toBe(source.path);
      expect(plan.existingPaths).toEqual([source.path]);
      expect(() => service.start(plan.id, { overwrite: true })).toThrow("Confirm replacing the source");
      expect(await readFile(source.path, "utf8")).toBe("original");
      service.start(plan.id, { overwrite: true, replaceSource: true });
      await service.waitForIdle();
      expect(service.current?.items[0]?.status).toBe("completed");
      expect(await readFile(source.path, "utf8")).toBe("new export");
   });
   it("rejects a hard link alias to the source", async () => {
      const { directory, source, request, service } = await fixture();
      await link(source.path, join(directory, "clip.mp4"));
      await expect(service.plan(source, request)).rejects.toThrow("linked to the source video");
   });
   it("preserves an existing file when publishing fails", async () => {
      const { directory, source } = await fixture();
      const output = join(directory, "clip.mp4");
      await writeFile(output, "old export");
      await expect(publishOutput(join(directory, "missing.tmp"), output, true, source.path)).rejects.toThrow();
      expect(await readFile(output, "utf8")).toBe("old export");
   });
   it("preserves the source when publishing its replacement fails", async () => {
      const { directory, source } = await fixture();
      await expect(publishOutput(join(directory, "missing.tmp"), source.path, true, source.path, true)).rejects.toThrow();
      expect(await readFile(source.path, "utf8")).toBe("original");
   });
});
describe("exports made while the panel is open", () => {
   it("saves nothing under its name before Export, then saves the file it already made", async () => {
      const { directory, source, request, service } = await fixture();
      await service.prepare(source, request);
      expect((await readdir(directory)).sort()).toEqual([".attacut-work", "source.mp4"]);
      const plan = await service.plan(source, request);
      service.start(plan.id);
      await service.waitForIdle();
      expect(service.current?.items[0]?.status).toBe("completed");
      expect(exportCuts).not.toHaveBeenCalled();
      expect(await readFile(join(directory, "clip.mp4"), "utf8")).toBe("early export");
      expect((await readdir(directory)).sort()).toEqual(["clip.mp4", "source.mp4"]);
   });
   it("keeps its work when only the name changes", async () => {
      const { directory, source, request, service } = await fixture();
      await service.prepare(source, request);
      const renamed = { ...request, items: [{ ...request.items[0]!, name: "renamed" }] };
      await service.prepare(source, renamed);
      expect(makeCuts).toHaveBeenCalledTimes(1);
      service.start((await service.plan(source, renamed)).id);
      await service.waitForIdle();
      expect((await readdir(directory)).sort()).toEqual(["renamed.mp4", "source.mp4"]);
   });
   it("exports again when the settings no longer match", async () => {
      const { directory, source, request, service } = await fixture();
      await service.prepare(source, request);
      service.start((await service.plan(source, { ...request, lossless: true })).id);
      await service.waitForIdle();
      expect(exportCuts).toHaveBeenCalledTimes(1);
      expect(await readFile(join(directory, "clip.mp4"), "utf8")).toBe("new export");
      expect((await readdir(directory)).sort()).toEqual(["clip.mp4", "source.mp4"]);
   });
   it("leaves nothing behind when the panel closes", async () => {
      const { directory, source, request, service } = await fixture();
      await service.prepare(source, request);
      service.discardEarly();
      await service.waitForIdle();
      expect(await readdir(directory)).toEqual(["source.mp4"]);
   });
   it("falls back to the normal export when the early one fails", async () => {
      const { directory, source, request, service } = await fixture();
      vi.mocked(makeCuts).mockRejectedValueOnce(new Error("The engine stopped."));
      await service.prepare(source, request);
      service.start((await service.plan(source, request)).id);
      await service.waitForIdle();
      expect(service.current?.items[0]?.status).toBe("completed");
      expect(await readFile(join(directory, "clip.mp4"), "utf8")).toBe("new export");
   });
   it("exports again when the output folder was deleted while the panel was open", async () => {
      const { directory, source, request, service } = await fixture();
      for (const recreated of [false, true]) {
         const output = join(directory, `deleted ${recreated}`);
         await mkdir(output);
         await service.prepare(source, { ...request, directory: output });
         await rm(output, { recursive: true });
         if (recreated) await mkdir(output);
         const plan = await service.plan(source, { ...request, directory: output });
         expect(plan.directoryMissing).toBe(!recreated);
         service.start(plan.id, { createDirectory: true });
         await service.waitForIdle();
         expect(service.current?.items[0]).toMatchObject({ status: "completed", error: null });
         expect(await readdir(output)).toEqual(["clip.mp4"]);
      }
   });
   it("still asks before replacing a file", async () => {
      const { directory, source, request, service } = await fixture();
      const output = join(directory, "clip.mp4");
      await writeFile(output, "old export");
      await service.prepare(source, request);
      const plan = await service.plan(source, request);
      expect(() => service.start(plan.id)).toThrow("Confirm replacing");
      expect(await readFile(output, "utf8")).toBe("old export");
      service.start(plan.id, { overwrite: true });
      await service.waitForIdle();
      expect(await readFile(output, "utf8")).toBe("early export");
   });
   it("waits for Export before heavy re-encoding or replacing the source", async () => {
      const { source, request, service } = await fixture();
      await service.prepare(source, { ...request, items: [{ ...request.items[0]!, name: "source" }] });
      vi.mocked(analyzeCut).mockResolvedValueOnce({
         execution: "trim",
         clip: request.items[0]!.clip,
         method: "boundary",
         encodedSeconds: 20,
         message: "Re-encoded",
         spans: [],
         range: { start: 0, end: 0 },
      });
      await service.prepare(source, { ...request, items: [{ name: "clip", clip: { id: "b", color: 0, start: 1, end: 9 } }] });
      expect(makeCuts).not.toHaveBeenCalled();
   });
   it("stops with the export when that is cancelled", async () => {
      const { directory, source, request, service } = await fixture();
      vi.mocked(makeCuts).mockImplementationOnce(
         (_source, _cuts, _target, options) => new Promise((_resolve, reject) => options.signal!.addEventListener("abort", () => reject(new Error("Stopped."))))
      );
      void service.prepare(source, request);
      await vi.waitFor(() => expect(makeCuts).toHaveBeenCalled());
      service.start((await service.plan(source, request)).id);
      service.cancel();
      await service.waitForIdle();
      expect(service.current?.items[0]?.status).toBe("cancelled");
      expect(exportCuts).not.toHaveBeenCalled();
      expect(await readdir(directory)).toEqual(["source.mp4"]);
   });
});

describe("output filenames", () => {
   it("rejects names that collide after sanitizing instead of silently adding suffixes", async () => {
      const { source, request, service } = await fixture();
      const items = [request.items[0]!, { name: "CLIP", clip: { id: "b", color: 1, start: 1, end: 2 } }];
      await expect(service.plan(source, { ...request, items })).rejects.toThrow("same file name");
      expect(analyzeCut).not.toHaveBeenCalled();
   });
});

describe("clip chapters", () => {
   it("places one chapter per clip on the joined timeline, including clips joined into one cut", async () => {
      const { clipChapters } = await import("./exports.ts");
      const items = [
         { name: "Clip 3", clip: { id: "c", color: 0, start: 8, end: 9 } },
         { name: "Clip 1", clip: { id: "a", color: 0, start: 1, end: 3 } },
         { name: "Clip 2", clip: { id: "b", color: 0, start: 3, end: 5 } },
      ];
      // Adjacent clips a and b joined into one cut; the cuts snapped slightly to frames.
      const cuts = [{ clip: { id: "a", color: 0, start: 1.01, end: 5 } }, { clip: { id: "c", color: 0, start: 8, end: 9.02 } }];
      const chapters = clipChapters(items, cuts);
      expect(chapters.map((chapter) => chapter.title)).toEqual(["Clip 1", "Clip 2", "Clip 3"]);
      expect(chapters[0]!.start).toBe(0);
      expect(chapters[1]!.start).toBeCloseTo(1.99);
      expect(chapters[1]!.end).toBeCloseTo(3.99);
      expect(chapters[2]!.start).toBeCloseTo(3.99);
      expect(chapters[2]!.end).toBeCloseTo(5.01);
   });
});
