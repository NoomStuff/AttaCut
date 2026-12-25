import { afterEach, expect, it } from "vitest";
import { link, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { savedSessionSchema } from "../shared/editing";
import { projectHasChanges } from "../shared/project";
import { readProject, projectSourcePaths, validateProjectSource, writeProject } from "./project-document";

const folders: string[] = [];
afterEach(async () => {
   await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});
async function fixture() {
   const directory = await mkdtemp(join(tmpdir(), "attacut-project-"));
   folders.push(directory);
   const path = join(directory, "video.mp4");
   await writeFile(path, "source bytes");
   const info = await stat(path);
   const session = savedSessionSchema.parse({
      path,
      size: info.size,
      modified: info.mtimeMs,
      clips: [
         { id: "a", start: 1.125, end: 3.5, color: 4 },
         { id: "b", start: 5, end: 7.5, color: 1 },
      ],
      selectedId: "b",
      past: [{ clips: [{ id: "a", start: 0, end: 10, color: 0 }], selectedId: "a" }],
      future: [{ clips: [], selectedId: null }],
   });
   return { directory, session, path: join(directory, "edit.attacut") };
}

it("round trips clips and history with both source paths, without recovery metadata", async () => {
   const { session, path } = await fixture();
   const saved = await writeProject(path, session);
   const document = await readProject(path);
   expect(document.session).toEqual(session);
   expect(document.relativeSource).toBe("video.mp4");
   expect(projectSourcePaths(path, document)).toEqual([session.path]);
   expect(projectHasChanges(saved)).toBe(false);
   expect(projectHasChanges({ ...saved, clips: [] })).toBe(true);
   expect(projectHasChanges({ ...saved, selectedId: "a" })).toBe(false);
   expect(projectHasChanges({ ...saved, clips: saved.clips.map(({ id, start, end, color }) => ({ color, end, start, id })) })).toBe(false);
   expect(await readFile(session.path, "utf8")).toBe("source bytes");
});

it("rejects a changed source and out-of-range undo history", async () => {
   const { session } = await fixture();
   const media = { size: session.size, modified: session.modified, duration: 10 };
   expect(() => validateProjectSource(session, media)).not.toThrow();
   expect(() => validateProjectSource(session, { ...media, size: media.size + 1 })).toThrow("original video has changed");
   expect(() => validateProjectSource(session, { ...media, modified: media.modified + 1 })).toThrow("original video has changed");
   expect(() => validateProjectSource(session, { ...media, duration: 9 })).toThrow("extend past the end");
});

it("protects the source and its hard links, and keeps existing files on a failed save", async () => {
   const { session, directory, path } = await fixture();
   await expect(writeProject(session.path, session)).rejects.toThrow("cannot replace the source video");
   const alias = join(directory, "alias.attacut");
   await link(session.path, alias);
   await expect(writeProject(alias, session)).rejects.toThrow("linked to the source video");
   expect(await readFile(session.path, "utf8")).toBe("source bytes");
   await writeProject(path, session);
   const original = await readFile(path);
   await expect(writeProject(path, { ...session, path: resolve(directory, "missing.mp4") })).rejects.toThrow();
   expect(await readFile(path)).toEqual(original);
});

it("marks a cropped project so versions without cropping refuse it instead of dropping the crop", async () => {
   const { session, path } = await fixture();
   const crop = { x: 0, y: 140, width: 1920, height: 800 };
   const saved = await writeProject(path, { ...session, crop });
   expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ version: 3 });
   expect((await readProject(path)).session).toEqual({ ...session, crop });
   expect(projectHasChanges(saved)).toBe(false);
   expect(projectHasChanges({ ...saved, crop: undefined })).toBe(true);
   await writeProject(path, session);
   expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ version: 2 });
});
