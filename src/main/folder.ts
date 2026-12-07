import { readdir } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import type { FolderNeighbors } from "../shared/media.ts";
import { videoExtensions } from "./media/formats.ts";
import { pathKey } from "./files.ts";

const videos = new Set(videoExtensions.map((extension) => `.${extension}`));
// Explorer and Finder order names this way: "clip 2" before "clip 10", case ignored.
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Videos in a folder by name, the way file browsers list them. */
export async function folderVideos(directory: string): Promise<string[]> {
   const entries = await readdir(directory, { withFileTypes: true });
   return entries
      .filter((entry) => entry.isFile() && !entry.name.startsWith(".") && videos.has(extname(entry.name).toLowerCase()))
      .map((entry) => entry.name)
      .sort((a, b) => collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0))
      .map((name) => join(directory, name));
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
