import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ExportApproval, ExportJob, PlanRequest, Preferences } from "../shared/types";
import { EndCardStarts } from "./end-card-starts";
import { EndCards, type OpenExport } from "./end-cards";
import { detectEndCard } from "./media/end-card";
import { exportCuts } from "./media/cut";
import { publishOutput } from "./media/publish";
import type { ProbedSource } from "./media/probe";
import type { SourceProbe } from "./source-probe";

vi.mock("./media/end-card", () => ({ detectEndCard: vi.fn(async (source: { path: string }) => (source.path.includes("plain") ? null : 6)) }));
vi.mock("./media/cut", () => ({
   analyzeCut: vi.fn(async (_source: unknown, clip: unknown) => ({
      clip,
      method: "copy",
      encodedSeconds: 0,
      message: "",
      spans: [],
      range: { start: 0, end: 0 },
   })),
   exportCuts: vi.fn(async (source: ProbedSource, _cuts: unknown, destination: string, options: { overwrite: boolean; replaceSource: boolean }) => {
      await writeFile(`${destination}.tmp`, `cut ${basename(source.path)}`);
      await publishOutput(`${destination}.tmp`, destination, options.overwrite, source.path, options.replaceSource);
   }),
}));

const folders: string[] = [];
afterEach(async () => {
   vi.clearAllMocks();
   for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});

async function fixture(names: string[], pattern = "{source} (Trim)") {
   const directory = await mkdtemp(join(tmpdir(), "attacut-end-cards-"));
   folders.push(directory);
   for (const name of names) await writeFile(join(directory, name), name);
   const probe = {
      look: async (path: string) =>
         ({
            id: path,
            path,
            name: basename(path),
            directory,
            extension: ".mp4",
            exportExtension: ".mp4",
            duration: 10,
            streams: [],
         }) as unknown as ProbedSource,
   } as unknown as SourceProbe;
   const preferences = {
      outputDirectory: "",
      combinedNamePattern: pattern,
      exportContainer: "auto",
      exportLossless: false,
      exportClipChapters: false,
      exportAudio: { mode: "default" },
   } as unknown as Preferences;
   const jobs: ExportJob[] = [];
   const cards = new EndCards(
      probe,
      new EndCardStarts(join(directory, "stored", "end-cards.json"), 1),
      () => preferences,
      (job) => jobs.push(job)
   );
   const at = (name: string) => join(directory, name);
   const request: PlanRequest = {
      sourceId: "open",
      directory,
      mode: "combined",
      name: "My name",
      items: [{ name: "Clip 1", clip: { id: "a", color: 0, start: 1, end: 5 } }],
   };
   const begin = async (ids: string[], open: OpenExport, approval?: ExportApproval) => cards.start((await cards.plan(ids, open)).id, approval);
   const find = async (...files: string[]) => (await Promise.all(files.map((name) => cards.check(at(name), true)))).flatMap((video) => video?.id ?? []);
   return { directory, at, cards, jobs, find, begin, open: { path: at(names[0]!), request, pattern } };
}

it("exports the open video as its panel asks and the others without their end card", async () => {
   const { directory, at, cards, jobs, find, open, begin } = await fixture(["a.mp4", "b.mp4", "plain.mp4"]);
   const ids = await find("a.mp4", "b.mp4", "plain.mp4");
   expect(ids).toHaveLength(2);
   expect(await begin(ids, open)).toMatchObject({ sourceId: null, running: true });
   await cards.waitForIdle();
   expect((await readdir(directory)).sort()).toEqual(["My name.mp4", "a.mp4", "b (Trim).mp4", "b.mp4", "plain.mp4"]);
   expect(
      vi.mocked(exportCuts).mock.calls.map(([, cuts]) => (cuts as { clip: { start: number; end: number } }[]).map(({ clip }) => [clip.start, clip.end]))
   ).toEqual([[[1, 5]], [[0, 6]]]);
   expect(await readFile(at("b.mp4"), "utf8")).toBe("b.mp4");
   expect(jobs.at(-1)).toMatchObject({ running: false, items: [{ status: "completed" }, { status: "completed" }] });
});

it("leaves out videos that were cut before and never replaces a file nobody was asked about", async () => {
   const { at, cards, find, open } = await fixture(["a.mp4", "b.mp4", "c.mp4", "c (Trim).mp4"]);
   expect(await find("c.mp4")).toEqual([]);
   const ids = await find("b.mp4");
   const { id } = await cards.plan(ids, open);
   await writeFile(at("b (Trim).mp4"), "made meanwhile");
   cards.start(id);
   await cards.waitForIdle();
   expect(await readFile(at("b (Trim).mp4"), "utf8")).toBe("made meanwhile");
   expect(cards.current?.items[0]).toMatchObject({ status: "failed", error: expect.stringContaining("was added to the folder") });
});

it("reads a file again only after it changed", async () => {
   const { at, cards } = await fixture(["a.mp4", "plain.mp4"]);
   const look = () => Promise.all(["a.mp4", "plain.mp4"].map((name) => cards.check(at(name), false)));
   expect((await look()).map((video) => video?.name)).toEqual(["a.mp4", undefined]);
   cards.clear();
   expect((await look()).map((video) => video?.name)).toEqual(["a.mp4", undefined]);
   expect(detectEndCard).toHaveBeenCalledTimes(2);
   await writeFile(at("plain.mp4"), "something longer");
   await look();
   expect(detectEndCard).toHaveBeenCalledTimes(3);
});

it("keeps one id for a file until it changes, also when it is checked twice at once", async () => {
   const { at, cards } = await fixture(["a.mp4", "b.mp4"]);
   const [first, second] = await Promise.all([cards.check(at("b.mp4"), false), cards.check(at("b.mp4"), true)]);
   expect(second!.id).toBe(first!.id);
   expect((await cards.check(at("b.mp4"), true))!.id).toBe(first!.id);
   await writeFile(at("b.mp4"), "something longer");
   expect((await cards.check(at("b.mp4"), true))!.id).not.toBe(first!.id);
});

it("doesn't offer what a running export still has to cut", async () => {
   const { at, cards, find, open, begin } = await fixture(["a.mp4", "b.mp4", "c.mp4"]);
   const ids = await find("b.mp4", "c.mp4");
   await begin(ids, open);
   expect(await cards.check(at("c.mp4"), true)).toBeNull();
   cards.cancel();
   await cards.waitForIdle();
   expect((await cards.check(at("c.mp4"), true))!.id).toBe(ids[1]);
});

it("replaces originals only after that was confirmed", async () => {
   const { directory, at, cards, begin, open } = await fixture(["a.mp4", "b.mp4", "c.mp4"], "{source}");
   // A pattern that names files after the video itself doesn't make them look done.
   const ids = (await Promise.all(["a.mp4", "b.mp4", "c.mp4"].map((name) => cards.check(at(name), true)))).map((video) => video!.id);
   const own = { ...open, request: { ...open.request, name: "a" } };
   const plan = await cards.plan(ids, own);
   expect(plan).toMatchObject({ sourcePath: at("a.mp4"), originals: ["a.mp4", "b.mp4", "c.mp4"].map(at), existingPaths: ["a.mp4", "b.mp4", "c.mp4"].map(at) });
   expect(() => cards.start(plan.id, { overwrite: true })).toThrow("Confirm replacing the original videos");
   expect(await readFile(at("b.mp4"), "utf8")).toBe("b.mp4");
   expect(await begin(ids, own, { overwrite: true, replaceSource: true })).toMatchObject({ sourceId: null, replacesSource: true });
   await cards.waitForIdle();
   expect(cards.current?.items.map((item) => item.error)).toEqual([null, null, null]);
   expect((await readdir(directory)).sort()).toEqual(["a.mp4", "b.mp4", "c.mp4"]);
   expect(await readFile(at("c.mp4"), "utf8")).toBe("cut c.mp4");
});

it("asks before replacing other files", async () => {
   const { at, cards, find, open } = await fixture(["a.mp4", "b.mp4", "Short b.mp4"]);
   const ids = await find("b.mp4");
   const plan = await cards.plan(ids, { ...open, pattern: "Short {source}" });
   expect(plan).toMatchObject({ existingPaths: [at("Short b.mp4")], originals: [], sourcePath: null });
   expect(() => cards.start(plan.id)).toThrow("Confirm replacing the existing files");
});

it("refuses names that would overwrite each other or another video of the export", async () => {
   const { cards, find, open } = await fixture(["a.mp4", "b.mp4", "c.mp4"]);
   const ids = await find("b.mp4", "c.mp4");
   await expect(cards.plan(ids, { ...open, pattern: "Meme" })).rejects.toThrow("Some videos export to the same file name");
   await expect(cards.plan(ids.slice(0, 1).concat(await find("a.mp4")), { ...open, request: { ...open.request, name: "b" } })).rejects.toThrow(
      "would replace another video"
   );
});

it("goes on after a failure and retries only what failed", async () => {
   const { at, cards, find, open, begin } = await fixture(["a.mp4", "b.mp4", "c.mp4"]);
   const ids = await find("b.mp4", "c.mp4");
   vi.mocked(exportCuts).mockRejectedValueOnce(new Error("Disk trouble"));
   await begin(ids, open);
   await cards.waitForIdle();
   expect(cards.current?.items.map((item) => item.status)).toEqual(["failed", "completed"]);
   cards.clear();
   cards.retry();
   await cards.waitForIdle();
   expect(cards.current?.items.map((item) => item.status)).toEqual(["completed", "completed"]);
   expect(exportCuts).toHaveBeenCalledTimes(3);
   expect(await readFile(at("b (Trim).mp4"), "utf8")).toBe("cut b.mp4");
});

it("stops after the current file when cancelled", async () => {
   const { cards, find, open, begin } = await fixture(["a.mp4", "b.mp4", "c.mp4"]);
   const ids = await find("b.mp4", "c.mp4");
   await begin(ids, open);
   cards.cancel();
   await cards.waitForIdle();
   expect(cards.current).toMatchObject({ running: false, items: [{ status: "cancelled" }, { status: "cancelled" }] });
   expect(exportCuts).not.toHaveBeenCalled();
});

it("drops a check that was still running when the look ended", async () => {
   const { at, cards, open } = await fixture(["a.mp4", "b.mp4"]);
   let finish: (end: number) => void = () => {};
   vi.mocked(detectEndCard).mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
   const check = cards.check(at("b.mp4"), true);
   await vi.waitFor(() => expect(detectEndCard).toHaveBeenCalled());
   cards.clear();
   finish(6);
   await expect(check).rejects.toThrow();
   await expect(cards.plan(["gone"], open)).rejects.toThrow("Open the export panel again.");
   expect(() => cards.start("gone")).toThrow("Open the export panel again.");
});

it("names the others with the pattern it was given and counts through them", async () => {
   const { directory, cards, find, open, begin } = await fixture(["a.mp4", "b.mp4", "c.mp4"]);
   const ids = await find("a.mp4", "b.mp4", "c.mp4");
   await begin(ids, { ...open, pattern: "Meme {n} of {count}" });
   await cards.waitForIdle();
   expect((await readdir(directory)).filter((name) => name.length > 5).sort()).toEqual(["Meme 2 of 3.mp4", "Meme 3 of 3.mp4", "My name.mp4"]);
});

it("asks before making a folder", async () => {
   const { at, cards, find, open } = await fixture(["a.mp4", "b.mp4"]);
   const ids = await find("b.mp4");
   const plan = await cards.plan(ids, { ...open, request: { ...open.request, directory: at("missing") } });
   expect(plan).toMatchObject({ directoryMissing: true, directory: at("missing") });
   expect(() => cards.start(plan.id)).toThrow("Confirm creating the output folder");
   cards.start(plan.id, { createDirectory: true });
   await cards.waitForIdle();
   expect(await readdir(at("missing"))).toEqual(["b (Trim).mp4"]);
});
