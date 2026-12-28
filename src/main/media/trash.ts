import { mkdir, open, rename, rm, statfs } from "node:fs/promises";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { copyLargeFile, statOrNull } from "../files.ts";
import type { TrashSupport } from "../windows-shell.ts";
import { copyFileTimes, publishFree } from "./place.ts";
import { withTemporaryOutput } from "./transaction.ts";

export interface Trash {
   move: (path: string) => Promise<void>;
   /** Whether the trash would keep this file. Windows silently deletes what its Recycle Bin cannot hold. */
   support?: (path: string, size: number) => Promise<TrashSupport>;
   /** A folder on this computer. Files from a drive without a trash are copied here to reach one, and restoring puts them here. */
   copies?: string;
}
export interface BackupOptions {
   signal?: AbortSignal | undefined;
   /** Called while a file is copied to this computer, which takes as long as reading all of it. */
   onBackup?: ((fraction: number) => void) | undefined;
}
interface TrashRoute {
   /** The file's own drive can't keep it, so a copy goes to this computer's trash. */
   copies: boolean;
   problem: Error | null;
}

let trash: Trash | null = null;
/** The desktop shell supplies the platform trash. Without one, replacements are refused. */
export function configureTrash(value: Trash | ((path: string) => Promise<void>) | null): void {
   trash = typeof value === "function" ? { move: value } : value;
}
export const trashName = process.platform === "win32" ? "Recycle Bin" : "Trash";

/** A replacement refused before anything changed. `permanent` means retrying cannot help. */
function refusal(message: string, permanent: boolean): Error {
   return Object.assign(new Error(message), { code: "ETRASH", permanent });
}
const otherName = "Export under a different name instead.";
const closeIt = "If it's open in another app, close it and try again.";

/** How `path` can be replaced without losing it. Unknown answers count as a working trash. */
export async function trashRoute(path: string): Promise<TrashRoute> {
   const name = `"${basename(path)}"`;
   if (!trash) return { copies: false, problem: refusal(`AttaCut couldn't move ${name} to the ${trashName}, so it was left unchanged. ${otherName}`, true) };
   const info = await statOrNull(path);
   if (!info || !trash.support) return { copies: false, problem: null };
   const support = await trash.support(path, info.size).catch(() => "yes" as const);
   if (support === "yes") return { copies: false, problem: null };
   return { copies: true, problem: await copyProblem(path, info.size, unsupported[support](name)) };
}
const unsupported: Record<Exclude<TrashSupport, "yes">, (name: string) => string> = {
   removable: (name) => `${name} is on a drive without a ${trashName}`,
   other: (name) => `${name} is on a drive without a ${trashName}`,
   network: (name) => `${name} is on a network drive without a ${trashName}`,
   off: (name) => `This drive's ${trashName} deletes files right away instead of keeping ${name}`,
   size: (name) => `${name} is too big for this drive's ${trashName}`,
};

/** Why this computer's trash can't keep a copy of `path`, or null when it can. */
async function copyProblem(path: string, size: number, reason: string): Promise<Error | null> {
   if (!trash?.copies) return refusal(`${reason}, so AttaCut won't replace it. ${otherName}`, true);
   const support = trash.support ? await trash.support(join(trash.copies, basename(path)), size).catch(() => "other" as const) : "yes";
   if (support !== "yes") return refusal(`${reason}, and this PC's ${trashName} can't keep it either, so AttaCut won't replace it. ${otherName}`, true);
   const space = await statfs(trash.copies).catch(() => null);
   if (space && size > space.bavail * space.bsize)
      return refusal(
         `${reason}, and this PC doesn't have enough free space to keep a copy, so AttaCut won't replace it. Free up some space and try again.`,
         false
      );
   return null;
}

/** `trashRoute` for exports that check ahead; without a configured trash, publishing refuses on its own. */
export function replacementRoute(path: string): Promise<TrashRoute> {
   return trash ? trashRoute(path) : Promise.resolve({ copies: false, problem: null });
}

/** AttaCut's own readers can hold the file for a moment after the editor lets go of it. */
export async function whenReleased(work: () => Promise<void>): Promise<void> {
   for (let attempt = 0; ; attempt++)
      try {
         return await work();
      } catch (error) {
         if (attempt >= 3) throw error;
         await delay(300);
      }
}

/** Put a file that is about to be replaced in the trash. "copied" means the file itself is still in its place. */
export async function keepInTrash(path: string, options: BackupOptions = {}): Promise<"moved" | "copied"> {
   const { copies, problem } = await trashRoute(path);
   if (problem) throw problem;
   if (copies) {
      await copyToTrash(path, options);
      return "copied";
   }
   const name = `"${basename(path)}"`;
   try {
      await whenReleased(() => trash!.move(path));
   } catch {
      const info = await statOrNull(path);
      // Only Windows can tell ahead that a drive has no trash. Elsewhere a failed move is the first sign of it.
      if (info && !trash!.support && trash!.copies && !(await copyProblem(path, info.size, `${name} can't go to the ${trashName}`))) {
         await copyToTrash(path, options);
         return "copied";
      }
      throw refusal(`AttaCut couldn't move ${name} to the ${trashName}, so it was left unchanged. ${closeIt}`, false);
   }
   if (await statOrNull(path)) throw refusal(`AttaCut couldn't move ${name} to the ${trashName}, so it was left unchanged. ${otherName}`, false);
   return "moved";
}

/** Copy a file to this computer and trash the copy. The file itself is only read. */
async function copyToTrash(path: string, { signal, onBackup }: BackupOptions): Promise<void> {
   const { move, copies } = trash!;
   const name = `"${basename(path)}"`;
   // Windows refuses to rename a file another app holds, which would stop the replacement only after a long copy.
   await whenReleased(() => rename(path, path)).catch(() => {
      throw refusal(`AttaCut can't replace ${name}, so it was left unchanged. ${closeIt}`, false);
   });
   const before = await statOrNull(path);
   if (!before) throw refusal(`${name} was moved or deleted before AttaCut could replace it. Export again.`, false);
   onBackup?.(0);
   await mkdir(copies!, { recursive: true });
   await withTemporaryOutput(copies!, ".attacut-", async (temporary) => {
      const partial = join(temporary, basename(path));
      await copyLargeFile(path, partial, { signal, ...(onBackup ? { onProgress: onBackup } : {}) });
      const file = await open(partial, "r+");
      try {
         await file.sync();
      } finally {
         await file.close();
      }
      const [copy, after] = await Promise.all([statOrNull(partial), statOrNull(path)]);
      if (copy?.size !== before.size || after?.size !== before.size || after.mtimeMs !== before.mtimeMs)
         throw refusal(`${name} changed while AttaCut was copying it, so it was left unchanged. Try again.`, false);
      await copyFileTimes(partial, { accessed: before.atimeMs, modified: before.mtimeMs, created: before.birthtimeMs }).catch(() => undefined);
      signal?.throwIfAborted();
      // The trash remembers where a file was, so the copy leaves the work folder before it goes there.
      const copied = await publishFree(partial, join(copies!, basename(path)));
      await move(copied).catch(() => undefined);
      if (!(await statOrNull(copied))) return;
      await rm(copied, { force: true });
      throw refusal(`AttaCut couldn't put a copy of ${name} in this PC's ${trashName}, so it was left unchanged. ${otherName}`, false);
   });
}
