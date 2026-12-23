import type * as fs from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { copyLargeFile } from "./files";

// A drive that can share blocks would finish the copy before it could report or stop.
vi.mock("node:fs/promises", async (original) => {
   const actual = await original<typeof fs>();
   return { ...actual, copyFile: vi.fn().mockRejectedValue(Object.assign(new Error("no reflinks"), { code: "ENOTSUP" })) };
});

let folder: string;
beforeEach(async () => {
   folder = await mkdtemp(join(tmpdir(), "attacut-files-"));
});
afterEach(() => rm(folder, { recursive: true, force: true }));

it("copies every byte and reports progress", async () => {
   const data = randomBytes(9 * 1024 * 1024);
   await writeFile(join(folder, "a"), data);
   const progress: number[] = [];
   await copyLargeFile(join(folder, "a"), join(folder, "b"), { onProgress: (fraction) => progress.push(fraction) });
   expect((await readFile(join(folder, "b"))).equals(data)).toBe(true);
   expect(progress.length).toBeGreaterThan(1);
   expect(progress.at(-1)).toBe(1);
});

it("stops partway when cancelled, and never replaces a file", async () => {
   await writeFile(join(folder, "a"), randomBytes(24 * 1024 * 1024));
   const cancel = new AbortController();
   const copying = copyLargeFile(join(folder, "a"), join(folder, "b"), { signal: cancel.signal, onProgress: () => cancel.abort() });
   await expect(copying).rejects.toThrow(/abort/i);
   expect((await stat(join(folder, "b"))).size).toBeLessThan(24 * 1024 * 1024);
   await expect(copyLargeFile(join(folder, "a"), join(folder, "b"))).rejects.toThrow(/EEXIST/);
});
