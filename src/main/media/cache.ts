import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathKey } from "../files";
import type { ProbedSource } from "./probe.ts";

const cacheBytes = 128 * 1024 * 1024;

/** Where a source's derived data is kept. Any change to the file or `parts` gives another name. */
export function cachePath(folder: string, source: ProbedSource, kind: "wave" | "index", parts: unknown[]): string {
   const identity = [pathKey(source.path), source.fileIdentity, source.size, source.modified, source.duration, source.startOffset];
   const name = createHash("sha256")
      .update(JSON.stringify([...identity, ...parts]))
      .digest("hex");
   return join(folder, `${name}.${kind}`);
}

/** Marks a file as recently used and returns its contents. */
export async function readCached(path: string): Promise<Buffer | null> {
   return (await touchCached(path)) ? await readFile(path).catch(() => null) : null;
}
export function touchCached(path: string): Promise<boolean> {
   return utimes(path, new Date(), new Date()).then(
      () => true,
      () => false
   );
}

/** Written whole or not at all. A cache that cannot be written only costs time later. */
export async function writeCached(folder: string, path: string, parts: Uint8Array[]): Promise<void> {
   const temporary = join(folder, `${randomUUID()}.tmp`);
   try {
      await mkdir(folder, { recursive: true });
      await writeFile(temporary, Buffer.concat(parts));
      await rename(temporary, path);
      await pruneCache(folder);
   } catch {
      await rm(temporary, { force: true }).catch(() => undefined);
   }
}

/** Keeps the most recently used files within the budget. */
export async function pruneCache(folder: string, budget = cacheBytes): Promise<void> {
   const names = (await readdir(folder).catch(() => [] as string[])).filter((name) => /^[a-f0-9]{64}\.(wave|index)$/.test(name));
   const files = await Promise.all(names.map(async (name) => ({ path: join(folder, name), info: await stat(join(folder, name)).catch(() => null) })));
   let used = 0;
   for (const { path, info } of files.sort((a, b) => (b.info?.mtimeMs ?? 0) - (a.info?.mtimeMs ?? 0))) {
      used += info?.size ?? 0;
      if (used > budget) await rm(path, { force: true }).catch(() => undefined);
   }
}
