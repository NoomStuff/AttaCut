import { readChunks } from "../playback/wire";
import type { PlayChunk } from "../playback/videoFeed";

export interface SingleFramesRequest {
   url: string;
   /** Null when the engine encodes the pictures and sends their configuration. */
   config: VideoDecoderConfig | null;
   origin: number;
   signal: AbortSignal;
   onFrame: (ticks: number, frame: VideoFrame) => void;
}

/** Decodes pictures that each stand alone, such as keyframes across the timeline. */
export async function readSingleFrames({ url, config, origin, signal, onFrame }: SingleFramesRequest): Promise<void> {
   const response = await fetch(url, { signal });
   if (!response.ok || !response.body) throw new Error("The pictures could not be read.");
   const kept: EncodedVideoChunk[] = [];
   let decoding: VideoDecoderConfig | null = config;
   let decoder: VideoDecoder | null = null;
   const open = (failed: () => void): VideoDecoder => {
      const next = new VideoDecoder({
         output: (frame) => {
            if (!signal.aborted) onFrame(frame.timestamp, frame);
            frame.close();
         },
         error: failed,
      });
      next.configure({ ...decoding!, optimizeForLatency: true });
      return next;
   };
   const isOpen = (value: VideoDecoder | null): value is VideoDecoder => value?.state === "configured";
   let broken = false;
   try {
      for await (const { meta, data } of readChunks<PlayChunk>(response.body)) {
         if (signal.aborted) return;
         // Engine pictures are small H.264, which starts faster on the processor.
         decoding ??= meta.config
            ? { codec: meta.config.codec, codedWidth: meta.config.width, codedHeight: meta.config.height, hardwareAcceleration: "prefer-software" }
            : null;
         if (!decoding) return;
         let offset = 0;
         for (const [pts, , , size] of meta.packets) {
            const chunk = new EncodedVideoChunk({ type: "key", timestamp: pts - origin, data: data.subarray(offset, offset + size) });
            offset += size;
            kept.push(chunk);
            decoder ??= open(() => (broken = true));
            if (isOpen(decoder) && !broken) decoder.decode(chunk);
         }
      }
      if (isOpen(decoder) && !broken) await decoder.flush().catch(() => (broken = true));
      if (!broken || signal.aborted) return;
      // Some decoders refuse keyframes back to back, because the pictures between them are missing. Draining after each works.
      if (isOpen(decoder)) decoder.close();
      decoder = open(() => undefined);
      for (const chunk of kept) {
         if (signal.aborted || !isOpen(decoder)) return;
         decoder.decode(chunk);
         await decoder.flush();
      }
   } finally {
      if (isOpen(decoder)) decoder.close();
   }
}
