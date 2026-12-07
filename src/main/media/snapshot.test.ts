import { afterEach, expect, it } from "vitest";
import { mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SnapshotStore } from "./snapshot";

const folders: string[] = [];
afterEach(async () => {
   for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});
async function fixture() {
   const folder = await mkdtemp(join(tmpdir(), "attacut-snapshot-"));
   folders.push(folder);
   const source = join(folder, "recording.mp4");
   await writeFile(source, "original media");
   return { folder, source, store: new SnapshotStore(join(folder, "snapshots")) };
}

it("keeps the opened contents readable after the original is renamed, replaced, or deleted", async () => {
   const { folder, source, store } = await fixture();
   const snapshot = await store.instant(source, await stat(source));
   expect(snapshot?.kind).toBe("link");
   await rename(source, join(folder, "renamed.mp4"));
   await writeFile(source, "a different file");
   await rm(join(folder, "renamed.mp4"));
   expect(await readFile(snapshot!.path, "utf8")).toBe("original media");
   expect((await stat(snapshot!.path)).size).toBe("original media".length);
});
