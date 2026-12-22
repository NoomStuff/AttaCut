import { readChunks } from "../playback/wire";
import type { PlayChunk } from "../playback/videoFeed";
import type { DisposableCheck } from "./disposable";

/** Packets read ahead of the decoder. */
const readAhead = 64;

interface PacketRunOptions {
   url: string;
   origin: number;
   from: number;
   until: number;
   isDisposable: DisposableCheck;
   onChange: () => void;
}

/** The stored packets from one keyframe up to the next, kept so skimming back never reads them again. */
export class PacketRun {
   readonly chunks: EncodedVideoChunk[] = [];
   /** Times of the pictures nothing else needs. */
   readonly disposable = new Set<number>();
   readonly from: number;
   bytes = 0;
   done = false;
   failed = false;
   private wanted = readAhead;
   private wake: (() => void) | null = null;
   private readonly abort = new AbortController();

   constructor(options: PacketRunOptions) {
      this.from = options.from;
      void this.read(options);
   }

   /** Lets reading continue past the packets already used. */
   want(used: number): void {
      this.wanted = Math.max(this.wanted, used + readAhead);
      this.wake?.();
      this.wake = null;
   }

   dispose(): void {
      this.abort.abort();
      this.wake?.();
   }

   private async read({ url, origin, from, until, isDisposable, onChange }: PacketRunOptions) {
      const { signal } = this.abort;
      try {
         const response = await fetch(url, { signal });
         if (!response.ok || !response.body) throw new Error("The packets could not be read.");
         // Pictures shown before the next keyframe can be stored after it, so reading ends at the first packet shown later.
         reading: for await (const { meta, data } of readChunks<PlayChunk>(response.body)) {
            let offset = 0;
            for (const [pts, duration, key, size] of meta.packets) {
               const timestamp = pts - origin;
               if (timestamp > until) break reading;
               if (timestamp >= from || this.chunks.length) {
                  const packet = data.subarray(offset, offset + size);
                  if (isDisposable(packet)) this.disposable.add(timestamp);
                  this.chunks.push(
                     new EncodedVideoChunk({
                        type: key ? "key" : "delta",
                        timestamp,
                        ...(duration > 0 ? { duration } : {}),
                        data: packet,
                     })
                  );
                  this.bytes += size;
               }
               offset += size;
            }
            onChange();
            while (this.chunks.length >= this.wanted && !signal.aborted) await new Promise<void>((resolve) => (this.wake = resolve));
            if (signal.aborted) return;
         }
         this.done = true;
      } catch {
         this.failed = !signal.aborted;
      }
      if (!signal.aborted) onChange();
   }
}
