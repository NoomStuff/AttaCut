import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { EndCardStarts } from "./end-card-starts";

const folders: string[] = [];
afterEach(async () => {
   for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});
const file = async () => {
   folders.push(await mkdtemp(join(tmpdir(), "attacut-starts-")));
   return join(folders.at(-1)!, "end-cards.json");
};

it("remembers results after a restart, for the same file and rules", async () => {
   const path = await file();
   const first = new EndCardStarts(path, 1);
   expect(await first.get("/a/meme.mp4", "one")).toBeUndefined();
   first.set("/a/meme.mp4", "one", 6.5);
   first.set("/a/plain.mp4", "one", null);
   await first.save();
   expect(await readFile(path, "utf8")).not.toContain("meme");
   const second = new EndCardStarts(path, 1);
   expect(await second.get("/a/meme.mp4", "one")).toBe(6.5);
   expect(await second.get("/a/plain.mp4", "one")).toBeNull();
   expect(await second.get("/a/meme.mp4", "changed")).toBeUndefined();
   expect(await new EndCardStarts(path, 2).get("/a/meme.mp4", "one")).toBeUndefined();
});

it("starts over when its file is damaged", async () => {
   const path = await file();
   await writeFile(path, '{"rules":1,"starts":[["a"');
   const starts = new EndCardStarts(path, 1);
   expect(await starts.get("/a/meme.mp4", "one")).toBeUndefined();
   starts.set("/a/meme.mp4", "one", 2);
   await starts.save();
   expect(await new EndCardStarts(path, 1).get("/a/meme.mp4", "one")).toBe(2);
});
