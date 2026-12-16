import { primaryVideo, secondsAt, ticksAt } from "../../../shared/media";
import type { MediaSource, MediaStream } from "../../../shared/media";
import { AudioFeed, audioRate } from "./audioFeed";
import { VideoFeed } from "./videoFeed";
import type { FeedMode } from "./videoFeed";

/** Decoded frames held at once, sized so 4K stays near 64 MB. */
function frameLimit(width: number, height: number): number {
   return Math.max(4, Math.min(16, Math.floor((64 * 1024 * 1024) / Math.max(1, width * height * 1.5))));
}
/** A seek this far past what the running feed decoded restarts it instead of decoding through. */
const catchUpSeconds = 2;
/** Audio scheduled this close to running out stalls playback until more arrives. */
const audioLowSeconds = 0.04;
const audioResumeSeconds = 0.2;

function base64(value: string): Uint8Array {
   return Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
}

function aspect(stream: MediaStream): number {
   const [num = 1, den = 1] = (stream.sampleAspectRatio ?? "1:1").split(":").map(Number);
   return num > 0 && den > 0 ? num / den : 1;
}

/** Stored packets decode in the renderer unless WebCodecs lacks the codec or the picture needs the engine's tone mapping or deinterlacing. */
async function playbackMode(stream: MediaStream): Promise<{ mode: FeedMode; config: VideoDecoderConfig | null }> {
   const hdr = stream.colorTransfer === "smpte2084" || stream.colorTransfer === "arib-std-b67";
   const interlaced = !!stream.fieldOrder && stream.fieldOrder !== "progressive" && stream.fieldOrder !== "unknown";
   if (!stream.webCodec || hdr || interlaced) return { mode: "encode", config: null };
   const config: VideoDecoderConfig = {
      codec: stream.webCodec,
      codedWidth: stream.width,
      codedHeight: stream.height,
      ...(stream.description ? { description: base64(stream.description) } : {}),
   };
   try {
      const { supported } = await VideoDecoder.isConfigSupported(config);
      return supported ? { mode: "copy", config } : { mode: "encode", config: null };
   } catch {
      return { mode: "encode", config: null };
   }
}

interface Running {
   /** Source ticks playing at context time `at`. */
   from: number;
   at: number | null;
   rate: number;
   audio: AudioFeed | null;
   stalled: boolean;
}

/**
 * The editor's video surface. Mirrors the HTMLMediaElement members the editor uses and fires the same
 * events, while decoding with WebCodecs onto a canvas and playing audio through WebAudio. One AudioContext
 * clock drives both, and starving either side suspends it, so picture and sound cannot drift.
 */
export class VideoPlayer extends EventTarget {
   readonly canvas = document.createElement("canvas");
   source: MediaSource | null = null;
   paused = true;
   seeking = false;
   ended = false;
   readyState = 0;
   duration = NaN;
   videoWidth = 0;
   videoHeight = 0;
   error: Error | null = null;
   /** Source seconds of the picture on the canvas. */
   frameTime = 0;
   private context2d = this.canvas.getContext("2d", { alpha: false, desynchronized: false })!;
   private generation = 0;
   private mode: FeedMode = "copy";
   private feedRetried = false;
   private config: VideoDecoderConfig | null = null;
   private feed: VideoFeed | null = null;
   /** Ticks of the picture on the canvas, or null before the first. */
   private shown: number | null = null;
   private target: number | null = null;
   private position = 0;
   private running: Running | null = null;
   private resumeAfterSeek = false;
   private end = 0;
   private turn = 0;
   private drawSize = { width: 0, height: 0 };
   private animation = 0;
   private audioContext: AudioContext | null = null;
   private gain: GainNode | null = null;
   private tracks: number[] = [];
   private rate = 1;
   private level = 1;
   private silenced = false;

   constructor() {
      super();
      // UI tests and the agent app read playback state from the stage element.
      Object.defineProperty(this.canvas, "player", { value: this });
   }

   get currentSrc(): string {
      return this.source?.url ?? "";
   }

   get currentTime(): number {
      if (this.target !== null) return this.seconds(this.target);
      if (this.running?.at != null) return Math.min(this.duration, this.seconds(this.clockTicks()));
      return this.seconds(this.position);
   }
   set currentTime(seconds: number) {
      if (!this.source) return;
      this.seek(Math.max(0, Math.min(this.end, ticksAt(this.source.clock, seconds))));
   }

   get playbackRate(): number {
      return this.rate;
   }
   set playbackRate(value: number) {
      if (value === this.rate) return;
      this.rate = value;
      this.restartClock();
      this.emit("ratechange");
   }

   get volume(): number {
      return this.level;
   }
   set volume(value: number) {
      this.level = value;
      this.applyGain();
   }

   get muted(): boolean {
      return this.silenced;
   }
   set muted(value: boolean) {
      if (value === this.silenced) return;
      this.silenced = value;
      this.applyGain();
      this.restartClock();
   }

   /** Mixes the given audio streams. An empty list plays silently. */
   setAudioTracks(tracks: number[]): void {
      if (tracks.length === this.tracks.length && tracks.every((track, index) => track === this.tracks[index])) return;
      this.tracks = [...tracks];
      this.restartClock();
   }

   async load(source: MediaSource | null, at = 0): Promise<void> {
      const generation = ++this.generation;
      this.reset();
      this.source = source;
      if (!source) return;
      const stream = primaryVideo(source);
      if (!stream) return this.failWith(new Error("The video has no picture track."));
      const { mode, config } = await playbackMode(stream);
      if (generation !== this.generation) return;
      this.mode = mode;
      this.config = config;
      this.end = ticksAt(source.clock, source.duration);
      this.turn = ((-stream.rotation % 360) + 360) % 360;
      const width = Math.round(stream.width * aspect(stream));
      const height = stream.height;
      const scale = Math.min(1, 3840 / Math.max(width, height));
      this.drawSize = { width: Math.round(width * scale), height: Math.round(height * scale) };
      const sideways = this.turn === 90 || this.turn === 270;
      this.videoWidth = sideways ? this.drawSize.height : this.drawSize.width;
      this.videoHeight = sideways ? this.drawSize.width : this.drawSize.height;
      // Resizing clears the canvas, so a reload of the same video keeps its picture until the next one draws.
      if (this.canvas.width !== this.videoWidth) this.canvas.width = this.videoWidth;
      if (this.canvas.height !== this.videoHeight) this.canvas.height = this.videoHeight;
      this.duration = source.duration;
      this.readyState = 1;
      this.emit("durationchange");
      this.emit("loadedmetadata");
      if (this.target === null && this.shown === null) this.seek(Math.max(0, Math.min(this.end, ticksAt(source.clock, at))));
   }

   async play(): Promise<void> {
      if (!this.source || this.error) return;
      if (!this.paused) return;
      if (this.ended || this.position >= this.end) this.seek(0);
      this.ended = false;
      this.paused = false;
      this.emit("play");
      if (this.target !== null) {
         this.resumeAfterSeek = true;
         return;
      }
      await this.startClock();
   }

   pause(): void {
      if (this.paused) return;
      this.position = this.running?.at != null ? (this.shown ?? this.position) : this.position;
      this.stopClock();
      this.resumeAfterSeek = false;
      this.paused = true;
      this.emit("pause");
   }

   /** Stops reading the source file, leaving the picture on the canvas. */
   release(): void {
      this.generation++;
      if (!this.paused) {
         this.paused = true;
         this.emit("pause");
      }
      this.stopClock();
      this.feed?.dispose();
      this.feed = null;
      // Seeks and play wait for the next load, so nothing reopens the file while it is replaced.
      this.readyState = 0;
   }

   dispose(): void {
      this.generation++;
      this.reset();
      void this.audioContext?.close();
      this.audioContext = null;
   }

   private reset(): void {
      this.stopClock();
      this.feed?.dispose();
      this.feed = null;
      this.paused = true;
      this.seeking = false;
      this.ended = false;
      this.readyState = 0;
      this.duration = NaN;
      this.error = null;
      this.feedRetried = false;
      this.shown = null;
      this.target = null;
      this.position = 0;
      this.resumeAfterSeek = false;
      this.frameTime = 0;
   }

   private seconds(ticks: number): number {
      return this.source ? secondsAt(this.source.clock, ticks) : 0;
   }

   private emit(type: string): void {
      this.dispatchEvent(new Event(type));
   }

   private failWith(error: Error): void {
      this.error = error;
      this.stopClock();
      this.paused = true;
      this.seeking = false;
      this.target = null;
      this.emit("error");
   }

   private seek(ticks: number): void {
      if (this.running) {
         this.stopClock();
         if (!this.paused) this.resumeAfterSeek = true;
      }
      this.ended = false;
      this.target = ticks;
      this.position = ticks;
      if (!this.seeking) {
         this.seeking = true;
         this.emit("seeking");
      }
      const feed = this.feed;
      const earliest = Math.min(this.shown ?? Infinity, feed?.frames[0]?.timestamp ?? Infinity);
      const reachable =
         feed && !feed.error && earliest <= ticks && (feed.done || ticks <= Math.max(feed.decoded, earliest) + ticksAt(this.source!.clock, catchUpSeconds));
      if (!reachable) this.openFeed(ticks);
      this.update();
   }

   private openFeed(from: number): void {
      this.feed?.dispose();
      const source = this.source!;
      const url = `media://video/${encodeURIComponent(source.id)}?from=${from}&mode=${this.mode}`;
      const feed: VideoFeed = new VideoFeed({
         url,
         config: this.config,
         origin: source.clock.origin,
         limit: frameLimit(this.drawSize.width, this.drawSize.height),
         onChange: () => {
            if (this.feed === feed) this.update();
         },
      });
      this.feed = feed;
   }

   private draw(frame: VideoFrame): void {
      const { width, height } = this.drawSize;
      const context = this.context2d;
      context.setTransform(1, 0, 0, 1, 0, 0);
      if (this.turn === 90) context.setTransform(0, 1, -1, 0, height, 0);
      else if (this.turn === 180) context.setTransform(-1, 0, 0, -1, width, height);
      else if (this.turn === 270) context.setTransform(0, -1, 1, 0, 0, width);
      context.drawImage(frame, 0, 0, width, height);
      this.shown = frame.timestamp;
      this.feedRetried = false;
      this.frameTime = this.seconds(frame.timestamp);
      this.emit("frame");
   }

   /** Draws the newest frame at or before `ticks` and closes the frames it supersedes. Returns whether one was drawn. */
   private present(ticks: number, settle: boolean): boolean {
      const frames = this.feed!.frames;
      let index = -1;
      while (index + 1 < frames.length && frames[index + 1]!.timestamp <= ticks) index++;
      const known = index + 1 < frames.length || this.feed!.done;
      if (index < 0) {
         // The target precedes every decoded picture; the first one stands in for it.
         if (settle && frames.length && (this.shown === null || this.shown > ticks)) index = 0;
         else return settle && (known || (this.shown !== null && this.shown <= ticks && frames.length > 0));
      } else if (settle && frames[index]!.timestamp !== ticks && !known) {
         // Keep only the candidate while the next picture decodes, so a full queue never blocks it.
         for (const frame of frames.splice(0, index)) frame.close();
         this.feed!.release();
         return false;
      }
      const removed = frames.splice(0, index + 1);
      this.draw(removed.at(-1)!);
      for (const frame of removed) frame.close();
      this.feed!.release();
      return true;
   }

   private update(): void {
      const feed = this.feed;
      if (!feed || !this.source) return;
      if (feed.error) {
         if (this.mode === "copy" && feed.decodeFailed) {
            // The platform decoder refused these packets; the engine's preview always decodes.
            this.mode = "encode";
            this.config = null;
         } else if (this.feedRetried) return this.failWith(feed.error);
         // A source that failed to arrive, such as after an engine restart, gets one more try in the same mode.
         else this.feedRetried = true;
         this.openFeed(this.target ?? this.shown ?? this.position);
         return;
      }
      if (this.target !== null) {
         if (this.shown === this.target || this.present(this.target, true) || (feed.done && !feed.frames.length)) this.finishSeek();
         return;
      }
      if (this.running?.at != null) this.tick();
   }

   private finishSeek(): void {
      this.position = this.target!;
      this.target = null;
      this.seeking = false;
      if (this.readyState < 4) {
         this.readyState = 4;
         this.emit("loadeddata");
         this.emit("canplay");
      }
      this.emit("seeked");
      this.emit("timeupdate");
      if (this.resumeAfterSeek && !this.paused) {
         this.resumeAfterSeek = false;
         void this.startClock();
      }
   }

   private ensureAudio(): { context: AudioContext; gain: GainNode } {
      if (!this.audioContext || !this.gain) {
         this.audioContext = new AudioContext({ sampleRate: audioRate, latencyHint: "interactive" });
         this.gain = this.audioContext.createGain();
         this.gain.connect(this.audioContext.destination);
         this.applyGain();
      }
      return { context: this.audioContext, gain: this.gain };
   }

   private applyGain(): void {
      if (this.gain) this.gain.gain.value = this.silenced ? 0 : this.level;
   }

   private async startClock(): Promise<void> {
      if (!this.source || this.paused || this.running) return;
      const { context, gain } = this.ensureAudio();
      const from = this.shown ?? this.position;
      const audible = this.tracks.length > 0 && !this.silenced;
      const audio = audible
         ? new AudioFeed({
              url: `media://audio/${encodeURIComponent(this.source.id)}?from=${this.seconds(from)}&tracks=${this.tracks.join(",")}&tempo=${this.rate}`,
              context,
              output: gain,
              onChange: () => {
                 if (this.running?.audio === audio) this.tick();
              },
           })
         : null;
      const running: Running = { from, at: null, rate: this.rate, audio, stalled: false };
      this.running = running;
      await Promise.all([context.resume(), audio?.ready()]);
      if (this.running !== running) return;
      // Audio that failed to stream should not stop the picture.
      if (audio?.error) running.audio = null;
      running.at = context.currentTime + 0.02;
      running.audio?.begin(running.at);
      this.emit("playing");
      this.loop();
   }

   private stopClock(): void {
      cancelAnimationFrame(this.animation);
      this.animation = 0;
      const running = this.running;
      if (!running) return;
      this.running = null;
      running.audio?.dispose();
      if (running.stalled) void this.audioContext?.resume();
   }

   /** Picks up a new speed, track set or mute state from the current picture. */
   private restartClock(): void {
      if (!this.running || this.paused) return;
      this.position = this.shown ?? this.position;
      this.stopClock();
      void this.startClock();
   }

   private clockTicks(): number {
      const running = this.running!;
      const context = this.audioContext!;
      const latency = context.outputLatency || context.baseLatency || 0;
      const elapsed = Math.max(0, (context.currentTime - latency - running.at!) * running.rate);
      return running.from + ticksAt(this.source!.clock, elapsed);
   }

   private loop(): void {
      cancelAnimationFrame(this.animation);
      const step = () => {
         this.animation = 0;
         if (!this.running) return;
         this.tick();
         this.animation = requestAnimationFrame(step);
      };
      this.animation = requestAnimationFrame(step);
   }

   private tick(): void {
      const running = this.running;
      const feed = this.feed;
      const context = this.audioContext;
      if (!running || running.at === null || !feed || !context) return;
      const now = this.clockTicks();
      if (now >= this.end) {
         if (feed.frames.length) this.present(this.end, false);
         this.position = this.end;
         this.stopClock();
         this.paused = true;
         this.ended = true;
         this.emit("timeupdate");
         this.emit("pause");
         this.emit("ended");
         return;
      }
      this.present(now, false);
      this.position = this.shown ?? this.position;
      const audioLow =
         // A stream that failed mid-play holds nothing up; the picture carries on without it.
         running.audio &&
         !running.audio.done &&
         !running.audio.error &&
         running.audio.bufferedUntil - context.currentTime < (running.stalled ? audioResumeSeconds : audioLowSeconds);
      const videoLow = !feed.done && !feed.frames.length && this.shown !== null && now > this.shown + ticksAt(this.source!.clock, 0.1);
      const starved = !!audioLow || videoLow;
      if (starved !== running.stalled) {
         running.stalled = starved;
         if (starved) {
            void context.suspend();
            this.emit("waiting");
         } else {
            void context.resume();
            this.emit("playing");
         }
      }
   }
}
