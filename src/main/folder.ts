import { readdir } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import type { FolderNeighbors } from "../shared/media.ts";
import { videoExtensions } from "./media/formats.ts";
import { pathKey } from "./files.ts";

const videos = new Set(videoExtensions.map((extension) => `.${extension}`));
// Explorer and Finder order names this way: "clip 2" before "clip 10", case ignored.
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

async function folderVideos(directory: string): Promise<string[]> {
   const entries = await readdir(directory, { withFileTypes: true });
   return entries
      .filter((entry) => entry.isFile() && !entry.name.startsWith(".") && videos.has(extname(entry.name).toLowerCase()))
      .map((entry) => entry.name)
      .sort((a, b) => collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0))
      .map((name) => join(directory, name));
}

/** A folder can hold thousands of videos, so a look through it stays close to where it started. */
const nearbyLimit = 100;
/** The videos closest to `path` in its folder, in order and without itself. */
export async function nearbyVideos(path: string): Promise<string[]> {
   const fullPath = resolve(path);
   const files = await folderVideos(dirname(fullPath));
   const index = files.findIndex((file) => pathKey(file) === pathKey(fullPath));
   const first = Math.max(0, Math.min(index - nearbyLimit / 2, files.length - nearbyLimit));
   return files.slice(first, first + nearbyLimit).filter((_, position) => first + position !== index);
}

/**
 * The videos before and after `path` in its folder. A path missing from the listing, like a
 * file renamed a moment ago, still gets the neighbors it would sort between.
 */
export async function folderNeighbors(path: string): Promise<FolderNeighbors> {
   const fullPath = resolve(path);
   const files = await folderVideos(dirname(fullPath));
   const key = pathKey(fullPath);
   const name = basename(fullPath);
   const index = files.findIndex((file) => pathKey(file) === key);
   const after = index >= 0 ? index + 1 : files.findIndex((file) => collator.compare(basename(file), name) > 0);
   const before = index >= 0 ? index - 1 : (after < 0 ? files.length : after) - 1;
   const entry = (file: string | undefined) => (file ? { path: file, name: basename(file) } : null);
   return {
      previous: entry(files[before]),
      next: entry(after < 0 ? undefined : files[after]),
      position: index >= 0 ? index + 1 : null,
      count: files.length,
   };
}
