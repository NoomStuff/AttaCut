import { rename, stat } from "node:fs/promises";
import { sameFile, samePath, statOrNull } from "../files";
import { basename, dirname } from "node:path";
import { copyFileTimes, publishFree, publishNew } from "./place.ts";
import type { FileTimes } from "./place.ts";
import { hasSnapshot } from "./probe.ts";
import type { ProbedSource } from "./probe.ts";
import { keepInTrash, trashName, whenReleased } from "./trash.ts";
import type { BackupOptions } from "./trash.ts";
import { workJournal } from "./work-journal.ts";

export interface PublishOptions extends BackupOptions {
   /** Move a file this replaces to the Recycle Bin instead of discarding it. */
   trash?: boolean;
   times?: FileTimes;
   /** The source has a snapshot, so its original may be gone without changing the edit. */
   sourceMayBeMissing?: boolean;
}

export function exportPublishOptions(source: ProbedSource): PublishOptions {
   return {
      trash: true,
      sourceMayBeMissing: hasSnapshot(source),
      ...(source.times ? { times: { accessed: source.times.accessed, modified: source.modified, created: source.times.created } } : {}),
   };
}

/** Publish verified output; replacements require explicit approval. */
export async function publishOutput(
   temporary: string,
   destination: string,
   overwrite = false,
   source?: string,
   replaceSource = false,
   options: PublishOptions = {}
): Promise<void> {
   if (source) await protectSource(source, destination, replaceSource, options.sourceMayBeMissing);
   if (overwrite) {
      if (options.trash && (await statOrNull(destination))) {
         await workJournal()?.publishing(dirname(temporary), temporary, destination);
         if ((await keepInTrash(destination, options)) === "copied")
            await whenReleased(() => rename(temporary, destination)).catch((error: unknown) => {
               const message = `AttaCut couldn't replace "${basename(destination)}", so it was left unchanged. If it's open in another app, close it and try again.`;
               throw Object.assign(new Error(message, { cause: error }), { code: "ETRASH" });
            });
         else
            await publishNew(temporary, destination).catch(async (error: unknown) => {
               const original = `The original "${basename(destination)}" is in the ${trashName}, but the new file couldn't take its place`;
               const beside = await publishFree(temporary, destination, 2).catch(() => null);
               if (beside) throw new Error(`${original}, so it was saved as "${basename(beside)}". ${String(error)}`);
               throw new Error(`${original}. ${String(error)}`);
            });
      } else {
         // Same volume, so rename replaces the old file in one step, after the export is verified.
         await rename(temporary, destination);
      }
   } else await publishNew(temporary, destination);
   if (options.times) await copyFileTimes(destination, options.times).catch(() => undefined);
}

export async function protectSource(source: string, destination: string, replaceSource = false, sourceMayBeMissing = false): Promise<boolean> {
   const original = await stat(source).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" && sourceMayBeMissing) return null;
      if (error.code === "ENOENT") throw new Error("The original file was moved or deleted. Locate it, then export again.");
      throw error;
   });
   const output = await statOrNull(destination);
   const replacing = samePath(source, destination);
   if (replacing && !replaceSource) throw new Error("Confirm replacing the source video before exporting.");
   if (!replacing && output && original && (await sameFile(source, destination)))
      throw new Error("This filename is linked to the source video. Choose a different filename.");
   if (output && !output.isFile()) throw new Error("An output filename belongs to a folder. Choose a different filename.");
   return replacing;
}
