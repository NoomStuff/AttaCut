import { readChunks } from "./wire";

export const audioRate = 48000;
/** Audio buffered before playback starts, so the first chunk never arrives late. */
const startSeconds = 0.12;
/** Starting and stopping mid-sound clicks without a ramp this long. */
const fadeSeconds = 0.008;
/** Audio decoded ahead of what plays; the engine waits beyond this. */
const aheadSeconds = 3;

/**
 * Streams mixed stereo PCM from one position and schedules it on an AudioContext. Chunks queue until
 * `begin` fixes the context time of the first sample; after that each plays exactly after the last.
 */
export class AudioFeed {
   done = false;
   error: Error | null = null;
   private readonly abort = new AbortController();
   private readonly pending: AudioBuffer[] = [];
   private readonly voices = new Set<AudioBufferSourceNode>();
   private start: number | null = null;
   /** Samples received, and how many of them are scheduled. */
   private queued = 0;
   private scheduled = 0;
   private readonly context: AudioContext;
   private readonly output: GainNode;
   private readonly onChange: () => void;
   private readyWaiters: (() => void)[] = [];

   constructor(options: { url: string; context: AudioContext; output: AudioNode; onChange: () => void }) {
      this.context = options.context;
      this.output = options.context.createGain();
      this.output.connect(options.output);
      this.onChange = options.onChange;
      void this.run(options.url);
   }

   /** Resolves once enough audio arrived to start, or the stream ended or failed. */
   ready(): Promise<void> {
      if (this.isReady()) return Promise.resolve();
      return new Promise((resolve) => this.readyWaiters.push(resolve));
   }

   /** Plays the first sample at context time `at`. */
   begin(at: number): void {
      this.start = at;
      this.output.gain.setValueAtTime(0, at);
      this.output.gain.linearRampToValueAtTime(1, at + fadeSeconds);
      for (const buffer of this.pending.splice(0)) this.schedule(buffer);
   }

   /** Context time up to which audio is scheduled; playback past it would be silent. */
   get bufferedUntil(): number {
      return (this.start ?? this.context.currentTime) + this.queued / audioRate;
   }

   dispose(): void {
      this.abort.abort();
      const { gain } = this.output;
      const now = this.context.currentTime;
      gain.cancelScheduledValues(now);
      gain.setValueAtTime(gain.value, now);
      gain.linearRampToValueAtTime(0, now + fadeSeconds);
      for (const voice of this.voices) voice.stop(now + fadeSeconds);
      this.voices.clear();
      window.setTimeout(() => this.output.disconnect(), 200);
      this.pending.length = 0;
      this.settle();
   }

   private isReady(): boolean {
      return this.done || !!this.error || this.queued >= startSeconds * audioRate;
   }

   private settle(): void {
      for (const resolve of this.readyWaiters.splice(0)) resolve();
   }

   private schedule(buffer: AudioBuffer): void {
      const at = this.start! + this.scheduled / audioRate;
      this.scheduled += buffer.length;
      const voice = this.context.createBufferSource();
      voice.buffer = buffer;
      voice.connect(this.output);
      const late = this.context.currentTime - at;
      if (late >= buffer.duration) return;
      voice.start(Math.max(at, this.context.currentTime), Math.max(0, late));
      this.voices.add(voice);
      voice.onended = () => this.voices.delete(voice);
   }

   private async room(): Promise<void> {
      for (;;) {
         const ahead = this.start === null ? this.queued / audioRate - 1 : this.bufferedUntil - this.context.currentTime - aheadSeconds;
         if (ahead <= 0 || this.abort.signal.aborted) return;
         await new Promise((resolve) => setTimeout(resolve, Math.max(50, ahead * 1000)));
      }
   }

   private async run(url: string): Promise<void> {
      try {
         const response = await fetch(url, { signal: this.abort.signal });
         if (!response.ok || !response.body) throw new Error((await response.text()) || "Audio could not be read.");
         for await (const { meta, data } of readChunks<{ channels: number }>(response.body)) {
            await this.room();
            if (this.abort.signal.aborted) return;
            const channels = meta.channels;
            const samples = new Float32Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
            const length = Math.floor(samples.length / channels);
            if (!length) continue;
            const buffer = this.context.createBuffer(channels, length, audioRate);
            for (let channel = 0; channel < channels; channel++) {
               const plane = buffer.getChannelData(channel);
               for (let index = 0; index < length; index++) plane[index] = samples[index * channels + channel]!;
            }
            this.queued += length;
            if (this.start === null) this.pending.push(buffer);
            else this.schedule(buffer);
            if (this.isReady()) this.settle();
            this.onChange();
         }
         this.done = true;
      } catch (error) {
         if (this.abort.signal.aborted) return;
         this.error = error instanceof Error ? error : new Error(String(error));
      }
      this.settle();
      this.onChange();
   }
}
