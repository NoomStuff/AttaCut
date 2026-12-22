import { readChunks } from "./wire";

export type FeedMode = "copy" | "encode";
export interface PlayChunk {
   config?: { codec: string; width: number; height: number };
   /** [pts, duration, key, size] per packet, pts in absolute stream ticks. */
   packets: [number, number, number, number][];
}

/**
 * Decodes the primary video from one position onward. Decoded frames wait in `frames` in display
 * order, timestamped in source ticks; only a few are held, so the engine pauses while the player does.
 */
export class VideoFeed {
   readonly frames: VideoFrame[] = [];
   done = false;
   error: Error | null = null;
   /** Whether the platform decoder refused the packets, rather than the source failing to arrive. */
   decodeFailed = false;
   /** The newest frame time the decoder produced, in source ticks. */
   decoded = -Infinity;
   private readonly abort = new AbortController();
   private decoder: VideoDecoder | null = null;
   private wake: (() => void) | null = null;
   private readonly url: string;
   private readonly config: VideoDecoderConfig | null;
   private readonly origin: number;
   private readonly limit: number;
   private readonly onChange: () => void;

   constructor(options: {
      url: string;
      /** Decoder config for stored packets; encoded previews carry their own. */
      config: VideoDecoderConfig | null;
      origin: number;
      limit: number;
      onChange: () => void;
   }) {
      this.url = options.url;
      this.config = options.config;
      this.origin = options.origin;
      this.limit = options.limit;
      this.onChange = options.onChange;
      void this.run();
   }

   /** Call after taking frames out of `frames`, so decoding continues. */
   release(): void {
      const wake = this.wake;
      this.wake = null;
      wake?.();
   }

   dispose(): void {
      this.abort.abort();
      this.release();
      for (const frame of this.frames.splice(0)) frame.close();
      if (this.decoder?.state === "configured") this.decoder.close();
   }

   get disposed(): boolean {
      return this.abort.signal.aborted;
   }

   private full(): boolean {
      return this.frames.length + (this.decoder?.decodeQueueSize ?? 0) >= this.limit;
   }

   private async room(): Promise<void> {
      while (this.full() && !this.disposed) await new Promise<void>((resolve) => (this.wake = resolve));
   }

   private configure(config: VideoDecoderConfig): VideoDecoder {
      const decoder = new VideoDecoder({
         output: (frame) => {
            if (this.disposed) return frame.close();
            this.decoded = Math.max(this.decoded, frame.timestamp);
            this.frames.push(frame);
            if (this.frames.length > 1 && this.frames.at(-2)!.timestamp > frame.timestamp) this.frames.sort((a, b) => a.timestamp - b.timestamp);
            this.onChange();
         },
         error: (error) => this.fail(error, true),
      });
      decoder.addEventListener("dequeue", () => {
         if (!this.full()) this.release();
      });
      decoder.configure(config);
      return decoder;
   }

   private fail(error: unknown, decoding: boolean): void {
      if (this.disposed || this.error) return;
      this.error = error instanceof Error ? error : new Error(String(error));
      this.decodeFailed = decoding;
      this.onChange();
   }

   private async run(): Promise<void> {
      try {
         const response = await fetch(this.url, { signal: this.abort.signal });
         if (!response.ok || !response.body) throw new Error((await response.text()) || "The preview could not be read.");
         for await (const { meta, data } of readChunks<PlayChunk>(response.body)) {
            if (this.disposed) return;
            if (!this.decoder) {
               const config = this.config ?? (meta.config && { codec: meta.config.codec, codedWidth: meta.config.width, codedHeight: meta.config.height });
               if (!config) throw new Error("The preview has no decoder configuration.");
               this.decoder = this.configure({ ...config, optimizeForLatency: true });
            }
            let offset = 0;
            for (const [pts, duration, key, size] of meta.packets) {
               await this.room();
               if (this.disposed || this.error) return;
               this.decoder.decode(
                  new EncodedVideoChunk({
                     type: key ? "key" : "delta",
                     timestamp: pts - this.origin,
                     ...(duration > 0 ? { duration } : {}),
                     data: data.subarray(offset, offset + size),
                  })
               );
               offset += size;
            }
         }
         if (this.decoder?.state === "configured") await this.decoder.flush();
         if (this.disposed) return;
         this.done = true;
         this.onChange();
      } catch (error) {
         // WebCodecs throws DOMExceptions; a failed or interrupted read is a TypeError or plain Error.
         if (!this.disposed) this.fail(error, error instanceof DOMException);
      }
   }
}
