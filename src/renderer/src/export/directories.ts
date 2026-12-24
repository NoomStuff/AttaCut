import { recentDirectoryLimit } from "../../../shared/defaults";

const withoutSlash = (path: string) => path.trim().replace(/(?<=[^\\/:])[\\/]+$/, "");

/** Puts a chosen folder first. The video's own folder stays out, since the menu always offers it. */
export function rememberDirectory(recent: readonly string[], directory: string, sourceDirectory: string): string[] {
   const path = withoutSlash(directory);
   if (!path || path === withoutSlash(sourceDirectory)) return [...recent];
   return [path, ...recent.filter((item) => item !== path)].slice(0, recentDirectoryLimit);
}
