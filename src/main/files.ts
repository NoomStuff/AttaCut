import { constants, createReadStream, createWriteStream } from "node:fs";
import type { Stats } from "node:fs";
import { copyFile, rename, stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { resolve } from "node:path";

export async function statOrNull(path: string): Promise<Stats | null> {
   try {
      return await stat(path);
   } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
   }
}

/** Cache identity for a path. Windows paths compare case-insensitively. */
export function pathKey(path: string): string {
   return process.platform === "win32" ? path.toLowerCase() : path;
}

export function samePath(a: string, b: string): boolean {
   return pathKey(resolve(a)) === pathKey(resolve(b));
}

/** Whether two paths are links to one file. Windows file ids don't fit a number, and rounding makes different files look the same. */
export async function sameFile(a: string, b: string): Promise<boolean> {
   const [first, second] = await Promise.all([a, b].map((path) => stat(path, { bigint: true }).catch(() => null)));
   return !!first && !!second && first.dev === second.dev && first.ino === second.ino;
}

/** Copy through a sibling temporary so readers never see a partial file. */
export async function copyAtomically(from: string, to: string): Promise<void> {
   await copyFile(from, `${to}.tmp`);
   await rename(`${to}.tmp`, to);
}

/** Copies a file that may be many gigabytes, sharing its blocks where the drive can. Node's own copy reports nothing and can't be stopped. */
export async function copyLargeFile(
   from: string,
   to: string,
   options: { signal?: AbortSignal | undefined; onProgress?: (fraction: number) => void } = {}
): Promise<void> {
   const { signal, onProgress } = options;
   signal?.throwIfAborted();
   try {
      return await copyFile(from, to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE_FORCE);
   } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw error;
   }
   const { size } = await stat(from);
   let copied = 0;
   await pipeline(
      createReadStream(from, { highWaterMark: 4 * 1024 * 1024 }),
      async function* (source: AsyncIterable<Buffer>) {
         for await (const data of source) {
            yield data;
            copied += data.length;
            onProgress?.(copied / Math.max(1, size));
         }
      },
      createWriteStream(to, { flags: "wx" }),
      { signal }
   );
}
