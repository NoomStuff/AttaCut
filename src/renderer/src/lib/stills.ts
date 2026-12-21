import type { MediaSource } from "../../../shared/types";

/** Pictures of the open video, read one at a time so playback keeps the disk. Only the latest wish list is read. */
export class Stills {
   private readonly images = new Map<number, string>();
   private readonly listeners = new Set<() => void>();
   private wanted: number[] = [];
   private reading = false;
   private readonly source: MediaSource;
   private readonly width: number;
   private readonly limit: number;
   constructor(source: MediaSource, width: number, limit: number) {
      this.source = source;
      this.width = width;
      this.limit = limit;
   }
   /** Replaces whatever was still waiting. */
   want(times: number[]): void {
      this.wanted = times.filter((time) => !this.images.has(time));
      if (!this.reading) void this.read();
   }
   exact(time: number): string | null {
      return this.images.get(time) ?? null;
   }
   nearest(time: number): string | null {
      let best: number | null = null;
      for (const at of this.images.keys()) if (best === null || Math.abs(at - time) < Math.abs(best - time)) best = at;
      return best === null ? null : this.images.get(best)!;
   }
   subscribe = (listener: () => void): (() => void) => {
      this.listeners.add(listener);
      return () => this.listeners.delete(listener);
   };
   private async read(): Promise<void> {
      this.reading = true;
      for (let time = this.wanted.shift(); time !== undefined; time = this.wanted.shift()) {
         const url = await window.desktop.still(this.source.id, time, this.width).catch(() => null);
         if (!url) continue;
         this.images.set(time, url);
         if (this.images.size > this.limit) this.images.delete(this.images.keys().next().value!);
         for (const listener of this.listeners) listener();
      }
      this.reading = false;
   }
}
