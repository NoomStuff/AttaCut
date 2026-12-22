import { disposableCheck } from "./disposable";
import { PacketRun } from "./packetRun";

/** Packets given to the decoder at once. A jump waits for these, so there are few. */
const queueLimit = 8;
/** Stored packets kept across jumps. */
const keptBytes = 96 * 1024 * 1024;
/** Sweeping across keyframes reads none of them until the pointer stays between two of them this long. */
const settleMs = 30;

export interface FrameRequest {
   target: number;
   /** The keyframe before the target, and the one after. */
   from: number;
   until: number;
   /** Whether to decode the rest of the stretch once the target is out. */
   fill: boolean;
   /** Whether every picture is wanted. Otherwise the ones nothing else needs are left out, which is up to three times faster. */
   every: boolean;
}

interface Run {
   packets: PacketRun;
   used: number;
   skipped: Set<number>;
   /** The newest picture that came out. */
   reached: number;
   /** Settles once the decoder has given out every picture of a fully queued run. */
   drain: Promise<void> | null;
}

/**
 * Decodes exact pictures on demand, on the graphics card where it can. Moving forward continues from the last picture,
 * and only the newest request counts.
 */
export class ExactFrames {
   private readonly runs = new Map<number, PacketRun>();
   private decoder: VideoDecoder | null = null;
   private run: Run | null = null;
   private target: number | null = null;
   private fill = false;
   private every = false;
   private jumping = false;
   private waiting: FrameRequest | null = null;
   private settle = 0;
   private worked = false;
   private disposed = false;
   private readonly options: {
      config: VideoDecoderConfig;
      origin: number;
      url: (from: number) => string;
      onFrame: (ticks: number, frame: VideoFrame) => void;
      onError: () => void;
   };

   constructor(options: ExactFrames["options"]) {
      this.options = options;
   }

   request(request: FrameRequest): void {
      const { from } = request;
      if (this.run?.packets.from === from || this.runs.has(from)) {
         this.stopWaiting();
         return this.start(request);
      }
      const settling = this.waiting?.from === from;
      if (!settling) this.cancel();
      this.waiting = request;
      if (settling) return;
      this.settle = window.setTimeout(() => {
         const { waiting } = this;
         this.waiting = null;
         if (waiting) this.start(waiting);
      }, settleMs);
   }

   cancel(): void {
      this.target = null;
      this.fill = false;
      this.stopWaiting();
   }

   dispose(): void {
      this.disposed = true;
      this.cancel();
      for (const packets of this.runs.values()) packets.dispose();
      this.runs.clear();
      if (this.decoder?.state !== "closed") this.decoder?.close();
   }

   private stopWaiting(): void {
      window.clearTimeout(this.settle);
      this.waiting = null;
   }

   private start({ target, from, until, fill, every }: FrameRequest): void {
      this.target = target;
      this.fill = fill;
      this.every = every;
      let packets = this.runs.get(from);
      if (!packets || packets.failed) {
         // Only one unfinished read is worth keeping: the one under the pointer.
         for (const [key, other] of this.runs)
            if (!other.done) {
               other.dispose();
               this.runs.delete(key);
            }
         packets = new PacketRun({
            url: this.options.url(from),
            origin: this.options.origin,
            from,
            until,
            isDisposable: disposableCheck(this.options.config),
            onChange: () => this.pump(),
         });
      }
      this.runs.delete(from);
      this.runs.set(from, packets);
      this.trim();
      if (this.run?.packets !== packets || target <= this.run.reached || this.run.skipped.has(target)) void this.jump(packets);
      else this.pump();
   }

   private trim(): void {
      let bytes = 0;
      for (const packets of this.runs.values()) bytes += packets.bytes;
      for (const [key, packets] of this.runs) {
         if (bytes <= keptBytes || this.runs.size === 1) return;
         bytes -= packets.bytes;
         packets.dispose();
         this.runs.delete(key);
      }
   }

   /** Restarts decoding at a keyframe. Flushing keeps pictures of the previous run from mixing with the next. */
   private async jump(packets: PacketRun): Promise<void> {
      const next: Run = { packets, used: 0, skipped: new Set(), reached: -Infinity, drain: null };
      const previous = this.run;
      this.run = next;
      if (this.jumping) return;
      this.jumping = true;
      try {
         if (previous?.used) await (previous.drain ?? this.decoder?.flush());
      } catch {
         // The decoder's error callback handles it.
      }
      this.jumping = false;
      this.pump();
   }

   private open(): VideoDecoder {
      if (this.decoder && this.decoder.state !== "closed") return this.decoder;
      const decoder = new VideoDecoder({
         output: (frame) => {
            const { run } = this;
            this.worked = true;
            const ticks = frame.timestamp;
            // While a jump flushes, `run` already names the next stretch. Its leading pictures reference ones never decoded.
            if (!this.disposed && run && (this.jumping || ticks >= run.packets.from)) {
               this.options.onFrame(ticks, frame);
               if (!this.jumping) {
                  run.reached = Math.max(run.reached, ticks);
                  if (this.target !== null && ticks >= this.target) this.target = null;
               }
            }
            frame.close();
            this.pump();
         },
         error: () => {
            if (this.disposed) return;
            this.decoder = null;
            this.run = null;
            // Chromium can take an idle decoder back. One that never worked won't start working.
            if (!this.worked) this.options.onError();
         },
      });
      decoder.addEventListener("dequeue", () => this.pump());
      decoder.configure({ ...this.options.config, optimizeForLatency: true });
      this.decoder = decoder;
      return decoder;
   }

   private pump(): void {
      const { run } = this;
      if (this.disposed || this.jumping || !run || run.drain || (this.target === null && !this.fill)) return;
      const decoder = this.open();
      if (decoder.state !== "configured") return;
      const { packets } = run;
      while (run.used < packets.chunks.length && decoder.decodeQueueSize < queueLimit) {
         const chunk = packets.chunks[run.used++]!;
         if (!this.every && chunk.timestamp !== this.target && packets.disposable.has(chunk.timestamp)) run.skipped.add(chunk.timestamp);
         else decoder.decode(chunk);
      }
      packets.want(run.used);
      if (packets.done && run.used === packets.chunks.length) {
         run.drain = decoder.flush();
         run.drain.then(
            () => {
               if (this.run === run && !this.jumping) this.target = null;
            },
            () => undefined
         );
      }
   }
}
