import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RecentFiles } from "./recent.ts";
import type { RecentFile } from "../shared/recent.ts";
import type { SavedSession } from "../shared/editing.ts";

const folders: string[] = [];
const folder = async () => {
   const path = await mkdtemp(join(tmpdir(), "attacut-recent-"));
   folders.push(path);
   return path;
};
const file = (directory: string, name: string, kind: RecentFile["kind"] = "video"): RecentFile => ({
   path: join(directory, name),
   name,
   directory,
   duration: 12,
   kind,
});

afterEach(async () => {
   await Promise.all(folders.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("RecentFiles", () => {
   const session = (path: string, clips: SavedSession["clips"]): SavedSession => ({
      path,
      size: 100,
      modified: 1,
      duration: 12,
      clips,
      selectedId: clips[0]?.id ?? null,
      past: [{ clips: [{ id: "whole", start: 0, end: 12, color: 0 }], selectedId: "whole" }],
      future: [],
   });
   const split = [
      { id: "a", start: 0, end: 5, color: 0 },
      { id: "b", start: 5, end: 12, color: 1 },
   ];

   it("keeps each video's cuts and undo history across reloads, without reordering the list", async () => {
      const directory = await folder();
      const recent = new RecentFiles(directory);
      await recent.add(file(directory, "a.mp4"));
      await recent.add(file(directory, "b.mp4"));
      const changes: number[] = [];
      recent.onChange((files) => changes.push(files.length));
      await recent.keep(session(join(directory, "a.mp4"), split));
      expect(recent.files.map((item) => item.name)).toEqual(["b.mp4", "a.mp4"]);
      expect(changes).toEqual([]);
      // Opening it again moves it up and keeps the cuts.
      await recent.add(file(directory, "a.mp4"));
      const reloaded = new RecentFiles(directory);
      await reloaded.load();
      const kept = reloaded.session(join(directory, "a.mp4"));
      expect(kept?.clips).toEqual(split);
      expect(kept?.past).toEqual([{ clips: [{ id: "whole", start: 0, end: 12, color: 0 }], selectedId: "whole" }]);
      expect(reloaded.session(join(directory, "b.mp4"))).toBeNull();
      expect((await reloaded.entries())[0]).not.toHaveProperty("session");
   });
});
