import { createReadStream } from "node:fs";
import { link, open, rm, utimes } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { windowsShell } from "../windows-shell.ts";

/** Milliseconds since the epoch, as Node reports them. */
export interface FileTimes {
   accessed: number;
   modified: number;
   created: number;
}

export async function publishNew(temporary: string, destination: string): Promise<void> {
   try {
      await link(temporary, destination);
   } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!["EXDEV", "EPERM", "ENOTSUP", "ENOSYS"].includes(code ?? "")) throw error;
      const output = await open(destination, "wx");
      try {
         await pipeline(createReadStream(temporary), output.createWriteStream());
      } catch (copyError) {
         await output.close().catch(() => undefined);
         await rm(destination, { force: true }).catch(() => undefined);
         throw copyError;
      } finally {
         await output.close().catch(() => undefined);
      }
   }
   await rm(temporary, { force: true }).catch(() => undefined);
}

/** Give a finished file the first free name from `destination` itself, "name (2)", "name (3)" and so on. */
export async function publishFree(temporary: string, destination: string, first = 1): Promise<string> {
   const extension = extname(destination);
   const stem = basename(destination, extension);
   for (let suffix = first; ; suffix++) {
      const path = suffix === 1 ? destination : join(dirname(destination), `${stem} (${suffix})${extension}`);
      try {
         await publishNew(temporary, path);
         return path;
      } catch (error) {
         if ((error as NodeJS.ErrnoException).code !== "EEXIST" || suffix >= 20) throw error;
      }
   }
}

/** Give an export the source's file dates. Linux cannot set a creation date. */
export async function copyFileTimes(path: string, times: FileTimes): Promise<void> {
   const accessed = new Date(times.accessed);
   // On macOS, moving the modified date before the creation date moves the creation date with it.
   if (process.platform === "darwin" && times.created > 0 && times.created < times.modified) await utimes(path, accessed, new Date(times.created));
   await utimes(path, accessed, new Date(times.modified));
   if (process.platform === "win32" && times.created > 0) await windowsShell.setCreated(path, times.created);
}

/** Remove a work directory. Windows keeps handles open briefly after a killed child, so retry. */
export async function removeTemporary(path: string): Promise<void> {
   for (let attempt = 0; ; attempt++) {
      try {
         await rm(path, { recursive: true, force: true });
         return;
      } catch (error) {
         const code = (error as NodeJS.ErrnoException).code;
         if (attempt >= 5 || !["EBUSY", "EPERM", "ENOTEMPTY", "EACCES"].includes(code ?? "")) throw error;
         await delay(100 * (attempt + 1));
      }
   }
}
