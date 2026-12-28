import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { pathKey } from "./files";

const storedSchema = z.object({ rules: z.number(), starts: z.array(z.tuple([z.string(), z.number().nullable()])) });
const limit = 50_000;
const saveDelay = 3000;

/**
 * Where the end card of every video looked at so far starts, or null without one. Going through a folder again, also after a
 * restart, only reads files that are new or changed. Other detection rules can find other cards, so those start over.
 */
export class EndCardStarts {
   private readonly path: string;
   private readonly rules: number;
   private readonly starts = new Map<string, number | null>();
   private loading: Promise<void> | null = null;
   private timer: NodeJS.Timeout | null = null;

   constructor(path: string, rules: number) {
      this.path = path;
      this.rules = rules;
   }
   /** Undefined when this file, as it is now, was never looked at. */
   async get(path: string, identity: string): Promise<number | null | undefined> {
      await (this.loading ??= this.load());
      return this.starts.get(this.key(path, identity));
   }
   set(path: string, identity: string, start: number | null): void {
      this.starts.set(this.key(path, identity), start);
      if (this.starts.size > limit) this.starts.delete(this.starts.keys().next().value!);
      this.timer ??= setTimeout(() => void this.save(), saveDelay).unref();
   }
   /** Losing the file only means reading the videos again. */
   async save(): Promise<void> {
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
      const temporary = `${this.path}.tmp`;
      try {
         await mkdir(dirname(this.path), { recursive: true });
         await writeFile(temporary, JSON.stringify({ rules: this.rules, starts: [...this.starts] }));
         await rename(temporary, this.path);
      } catch {
         /* The next result tries again. */
      }
   }
   /** Hashed, so the file doesn't list what someone watches. */
   private key(path: string, identity: string): string {
      return createHash("sha256")
         .update(JSON.stringify([pathKey(path), identity]))
         .digest("base64url")
         .slice(0, 22);
   }
   private async load(): Promise<void> {
      try {
         const stored = storedSchema.parse(JSON.parse(await readFile(this.path, "utf8")));
         if (stored.rules === this.rules) for (const [key, start] of stored.starts) this.starts.set(key, start);
      } catch {
         /* Nothing was stored yet, or it can't be read. */
      }
   }
}
