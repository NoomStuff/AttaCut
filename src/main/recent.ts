import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import { recentFileLimit, recentFileSchema, type RecentEntry, type RecentFile } from "../shared/recent.ts";
import type { SavedSession, SessionView } from "../shared/editing.ts";
import { encodeSession } from "../shared/session-codec.ts";
import { sessionStorageSchema } from "../shared/session-storage.ts";
import { samePath, statOrNull } from "./files.ts";

const document = z.object({ version: z.literal(1), files: z.array(z.unknown()) });

/**
 * Recently opened videos and projects, newest first. Kept apart from settings.json:
 * the renderer owns preferences and rewrites them whole, while only the main process
 * learns when a file actually opened.
 */
export class RecentFiles {
   files: RecentFile[] = [];
   private writes: Promise<void> = Promise.resolve();
   private readonly path: string;
   private readonly listeners = new Set<(files: RecentFile[]) => void>();
   constructor(directory: string) {
      this.path = join(directory, "recent.json");
   }
   /** A damaged list only costs history, so it starts empty instead of failing startup. */
   async load(): Promise<void> {
      try {
         const parsed = document.parse(JSON.parse(await readFile(this.path, "utf8")));
         this.files = parsed.files.flatMap((item) => {
            const file = recentFileSchema.safeParse(item);
            return file.success ? [file.data] : [];
         });
         this.files = this.files.slice(0, recentFileLimit);
      } catch {
         this.files = [];
      }
   }
   onChange(listener: (files: RecentFile[]) => void): () => void {
      this.listeners.add(listener);
      return () => this.listeners.delete(listener);
   }
   /** Moves the file to the top. A video keeps the cuts it was last left with. */
   add(file: RecentFile): Promise<void> {
      const previous = this.files.find((item) => samePath(item.path, file.path) && item.kind === file.kind);
      const entry = { ...file };
      if (entry.session === undefined && previous?.session !== undefined) entry.session = previous.session;
      if (!entry.view && previous?.view) entry.view = previous.view;
      this.files = [entry, ...this.files.filter((item) => !samePath(item.path, file.path))].slice(0, recentFileLimit);
      return this.changed();
   }
   /**
    * Stores a video's current cuts on its entry. A video that isn't listed yet, like one
    * reached by stepping through its folder, joins the list once its timeline is edited.
    */
   keep(session: SavedSession): Promise<void> {
      if (session.project) {
         const project = this.files.find((item) => item.kind === "project" && samePath(item.path, session.project!.path));
         if (!project || !session.view) return Promise.resolve();
         project.view = session.view;
         return this.changed(false);
      }
      const stored = encodeSession(session);
      const entry = this.files.find((item) => item.kind === "video" && samePath(item.path, session.path));
      if (entry) {
         entry.session = stored;
         return this.changed(false);
      }
      if (!edited(session)) return Promise.resolve();
      const path = resolve(session.path);
      return this.add({ path, name: basename(path), directory: dirname(path), duration: session.duration ?? 0, kind: "video", session: stored });
   }
   /** Where a project was last looked at. */
   projectView(path: string): SessionView | null {
      return this.files.find((item) => item.kind === "project" && samePath(item.path, path))?.view ?? null;
   }
   /** The cuts a video was last left with. */
   session(path: string): SavedSession | null {
      const entry = this.files.find((item) => item.kind === "video" && samePath(item.path, path));
      const parsed = entry?.session === undefined ? null : sessionStorageSchema.safeParse(entry.session);
      return parsed?.success ? { ...parsed.data, path: entry!.path } : null;
   }
   remove(path: string): Promise<void> {
      this.files = this.files.filter((item) => !samePath(item.path, path));
      return this.changed();
   }
   clear(): Promise<void> {
      this.files = [];
      return this.changed();
   }
   /** Entries with a missing flag, checked now: files move between visits. */
   async entries(): Promise<RecentEntry[]> {
      return Promise.all(
         this.files.map(async ({ path, name, directory, duration, kind }) => {
            const info = await statOrNull(path).catch(() => null);
            return { path, name, directory, duration, kind, missing: !info?.isFile() };
         })
      );
   }
   flush(): Promise<void> {
      return this.writes;
   }
   /** `listed` is false when only stored cuts changed, which nothing showing the list needs to hear about. */
   private changed(listed = true): Promise<void> {
      const files = this.files;
      if (listed) for (const listener of this.listeners) listener(files);
      // Serialize writes so an older list can never land after a newer one.
      this.writes = this.writes
         .catch(() => undefined)
         .then(async () => {
            if (!files.length) {
               await rm(this.path, { force: true });
               return;
            }
            await mkdir(dirname(this.path), { recursive: true });
            await writeFile(`${this.path}.tmp`, JSON.stringify({ version: 1, files }));
            await rename(`${this.path}.tmp`, this.path);
         });
      return this.writes;
   }
}

/** Anything other than the single clip across the whole video that a new timeline starts as. */
function edited(session: SavedSession): boolean {
   const [first, ...rest] = session.clips;
   return !first || rest.length > 0 || first.start > 0 || (session.duration !== undefined && Math.abs(first.end - session.duration) > 1e-6);
}
