import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { folderNeighbors, folderVideos } from "./folder.ts";

const folders: string[] = [];
const folder = async (names: string[]) => {
   const path = await mkdtemp(join(tmpdir(), "attacut-folder-"));
   folders.push(path);
   for (const name of names) await writeFile(join(path, name), "");
   return path;
};
afterEach(async () => {
   await Promise.all(folders.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

it("finds the neighbors of a listed file and stops at the ends", async () => {
   const path = await folder(["a.mp4", "b.mp4", "c.mp4"]);
   expect(await folderNeighbors(join(path, "b.mp4"))).toEqual({
      previous: { path: join(path, "a.mp4"), name: "a.mp4" },
      next: { path: join(path, "c.mp4"), name: "c.mp4" },
      position: 2,
      count: 3,
   });
   const first = await folderNeighbors(join(path, "a.mp4"));
   expect([first.previous, first.next?.name]).toEqual([null, "b.mp4"]);
   const last = await folderNeighbors(join(path, "c.mp4"));
   expect([last.previous?.name, last.next]).toEqual(["b.mp4", null]);
});

it("lists every video in a folder in order", async () => {
   const path = await folder(["clip 10.mp4", "clip 2.mp4", "clip 1.mp4", "notes.txt"]);
   expect((await folderVideos(path)).map((file) => basename(file))).toEqual(["clip 1.mp4", "clip 2.mp4", "clip 10.mp4"]);
   const large = await folder(Array.from({ length: 130 }, (_, index) => `${index}.mp4`));
   expect((await folderVideos(large)).map((file) => parseInt(basename(file)))).toEqual(Array.from({ length: 130 }, (_, index) => index));
});
