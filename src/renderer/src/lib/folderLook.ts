import type { DesktopApi } from "../../../shared/desktop";
import type { EndCardVideo } from "../../../shared/types";

type Desktop = Pick<DesktopApi, "folderVideos" | "checkEndCard">;
export interface FolderFinds {
   /** In folder order. */
   videos: EndCardVideo[];
   /** How far the look is, or null when it's done. */
   looking: { done: number; total: number } | null;
}

/** While in a hurry. Otherwise there is one, which rests half the time. */
const lookers = 3;
/** Files that were looked at before answer faster than this, without a read to rest from. */
const instant = 10;

/**
 * Finds the end cards in a folder. It goes slowly until someone waits for it, because reading a folder from a hard disk at
 * full speed makes seeking in the open video slow.
 */
export class FolderLook {
   private readonly folder: string;
   private readonly desktop: Desktop;
   private readonly emit: (finds: FolderFinds) => void;
   private files: string[] = [];
   private queue: string[] = [];
   private readonly videos = new Map<string, EndCardVideo>();
   /** An export can fail or be cancelled, so these are checked again. */
   private readonly exported = new Set<string>();
   private readonly resting = new Set<() => void>();
   private checking = 0;
   private hurry = false;
   private active = true;

   /** `path` is any video in the folder. */
   constructor(path: string, desktop: Desktop, emit: (finds: FolderFinds) => void) {
      this.folder = path;
      this.desktop = desktop;
      this.emit = emit;
      void this.list();
      for (let looker = 0; looker < lookers; looker++) void this.look(looker === 0);
   }
   /** Going faster also picks up what changed in the folder since the last time. */
   setHurry(hurry: boolean): void {
      if (this.hurry === hurry) return;
      this.hurry = hurry;
      if (!hurry) return;
      this.wake();
      void this.list();
      void this.recheck();
   }
   /** These were exported or left out. What was found while that export started stays. */
   forget(exported: Iterable<string>, left: Iterable<string>): void {
      const [done, skipped] = [new Set(exported), new Set(left)];
      for (const [file, { id }] of this.videos) {
         if (done.has(id)) this.exported.add(file);
         if (done.has(id) || skipped.has(id)) this.videos.delete(file);
      }
      this.show();
   }
   stop(): void {
      this.active = false;
      this.wake();
   }
   private async list(): Promise<void> {
      const files = await this.desktop.folderVideos(this.folder).catch(() => null);
      if (!files || !this.active) return;
      const known = new Set(this.files);
      this.queue.push(...files.filter((file) => !known.has(file)));
      this.files = files;
      this.wake();
      this.show();
   }
   private async recheck(): Promise<void> {
      const files = [...this.videos.keys(), ...this.exported];
      const next = async () => {
         for (let file = files.shift(); file !== undefined && this.active; file = files.shift()) {
            const video = await this.check(file);
            const exported = this.exported.has(file);
            // It was forgotten meanwhile.
            if (!exported && !this.videos.has(file)) continue;
            if (video) {
               this.videos.set(file, video);
               this.exported.delete(file);
            } else this.videos.delete(file);
         }
      };
      await Promise.all(Array.from({ length: lookers }, next));
      this.show();
   }
   private async look(steady: boolean): Promise<void> {
      while (this.active) {
         const file = steady || this.hurry ? this.queue.shift() : undefined;
         if (file === undefined) {
            await this.rest();
            continue;
         }
         const began = performance.now();
         this.checking++;
         const video = await this.check(file);
         this.checking--;
         if (video) this.videos.set(file, video);
         // A folder can hold thousands of videos, so the count moves in steps.
         const left = this.queue.length + this.checking;
         if (video || !left || left % Math.ceil(this.files.length / 100) === 0) this.show();
         const spent = performance.now() - began;
         if (this.active && !this.hurry && spent > instant) await this.rest(spent);
      }
   }
   /** A file that can't be read has nothing to offer. */
   private check(file: string): Promise<EndCardVideo | null> {
      return this.desktop.checkEndCard(file, true).catch(() => null);
   }
   private show(): void {
      if (!this.active) return;
      const total = this.files.length;
      const left = this.queue.length + this.checking;
      this.emit({
         videos: this.files.flatMap((file) => this.videos.get(file) ?? []),
         looking: left ? { done: Math.max(0, total - left), total } : null,
      });
   }
   /** Until there is something to do, or for a while. */
   private rest(time?: number): Promise<void> {
      return new Promise((resolve) => {
         const resume = () => {
            clearTimeout(timer);
            this.resting.delete(resume);
            resolve();
         };
         const timer = time === undefined ? undefined : setTimeout(resume, time);
         this.resting.add(resume);
      });
   }
   private wake(): void {
      for (const resume of [...this.resting]) resume();
   }
}
