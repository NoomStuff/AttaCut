import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { probeSource } from "./media/probe";
import type { ProbedSource } from "./media/probe";
import { waitForWork } from "./media/shared-work";
import type { Stats } from "node:fs";
import { keepPrivate } from "./app-log";

export function fileIdentity(info: Stats): string {
   return JSON.stringify([info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs, info.birthtimeMs]);
}

/** Only editor opens reuse metadata. Export verification always probes its input again. */
export class SourceProbe {
   private readonly cached = new Map<string, { identity: string; source: ProbedSource }>();
   private warming: { path: string; controller: AbortController; work: Promise<void> } | null = null;
   /** Background reads of the files next to the open one, so stepping to them skips ffprobe. */
   private readonly neighbors = new Map<string, Promise<unknown>>();

   /** Probes the startup file while Chromium loads the editor. Nothing is activated. */
   prefetch(path: string): Promise<void> {
      const fullPath = resolve(path);
      if (this.warming?.path === fullPath) return this.warming.work;
      this.cancelPrefetch();
      const controller = new AbortController();
      const work = this.read(fullPath, controller.signal).then(() => undefined);
      const warming = { path: fullPath, controller, work };
      this.warming = warming;
      const finished = () => {
         if (this.warming === warming) this.warming = null;
      };
      void work.then(finished, finished);
      return work;
   }

   cancelPrefetch(): void {
      this.warming?.controller.abort();
      this.warming = null;
   }

   /**
    * Probe a file next to the open one, so stepping to it skips ffprobe. An open of the same
    * file waits for this read instead of starting its own.
    */
   async warm(path: string, signal: AbortSignal): Promise<ProbedSource> {
      const fullPath = resolve(path);
      const work = this.read(fullPath, signal);
      this.neighbors.set(fullPath, work);
      try {
         return await work;
      } finally {
         if (this.neighbors.get(fullPath) === work) this.neighbors.delete(fullPath);
      }
   }

   /**
    * Probes one of the many files in a folder. It stays out of the metadata cache and the private names, which only
    * have room for the files someone works with.
    */
   async look(path: string, signal: AbortSignal): Promise<ProbedSource> {
      return probeSource(resolve(path), signal);
   }

   async open(path: string, signal?: AbortSignal): Promise<ProbedSource> {
      const fullPath = resolve(path);
      const neighbor = this.neighbors.get(fullPath);
      if (neighbor) await waitForWork(neighbor, signal).catch(() => signal?.throwIfAborted());
      if (this.warming?.path === fullPath) {
         // Cancelling an open stops its wait. Closing or choosing another input also
         // stops the speculative child, without sharing the new open's cancellation.
         await waitForWork(this.warming.work, signal).catch(() => undefined);
         signal?.throwIfAborted();
      } else this.cancelPrefetch();
      return this.read(fullPath, signal);
   }

   /** `fullPath` is already resolved by the public entry points. */
   private async read(fullPath: string, signal?: AbortSignal): Promise<ProbedSource> {
      keepPrivate(fullPath, "video");
      signal?.throwIfAborted();
      const identity = fileIdentity(await stat(fullPath));
      signal?.throwIfAborted();
      const cached = this.cached.get(fullPath);
      this.cached.delete(fullPath);
      if (cached?.identity === identity) {
         this.cached.set(fullPath, cached);
         const source = structuredClone(cached.source);
         source.id = randomUUID();
         source.url = `media://source/${source.id}`;
         return source;
      }
      const source = await probeSource(fullPath, signal);
      signal?.throwIfAborted();
      // A file may change while ffprobe reads it. Such a result must never enter the cache.
      const after = fileIdentity(await stat(fullPath));
      signal?.throwIfAborted();
      if (identity === after) {
         this.cached.set(fullPath, { identity, source: structuredClone(source) });
         while (this.cached.size > 8) this.cached.delete(this.cached.keys().next().value!);
      }
      return source;
   }
}
