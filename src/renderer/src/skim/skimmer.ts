import { primaryVideo, skimLimit, ticksAt } from "../../../shared/media";
import type { MediaSource } from "../../../shared/media";
import { resolveFrameTime } from "../../../shared/frames";
import { lowerBound } from "../../../shared/sorted";
import type { SourceFrames } from "../lib/frames";
import { playbackMode } from "../playback/player";
import type { VideoPlayer } from "../playback/player";
import type { FeedMode } from "../playback/videoFeed";
import { drawUpright, stageShape } from "../playback/stage";
import type { StageShape } from "../playback/stage";
import { ExactFrames } from "./exactFrames";
import { FilmSheet } from "./filmSheet";
import { readSingleFrames } from "./singleFrames";

/** Timeline px between the pictures prepared ahead of the pointer. */
const preparedSpacing = 14;
/** Pictures closer together than this many px add nothing to the sheet. */
const keptSpacing = 4;
/** Small enough that about 200 fit on two sheets. */
const smallPicture = { pixels: 512 * 288, sheets: 2 };
/** A stretch between keyframes at least this wide is decoded whole, so skimming back through it is instant. */
const fillWidth = 32;
/** Zoomed in until a frame is this wide, every picture is worth decoding. */
const wantedFramePx = 0.3;
/** How long a click waits for the video to show the frame before giving up. */
const handoverMs = 800;
/** Engine pictures cost far more than decoded packets, so they wait for the pointer to rest. */
const exactRestMs = 60;

interface View {
   start: number;
   end: number;
   width: number;
}

/** Fills the middle first, then the gaps, so a half-loaded timeline is covered evenly. */
function spreadOrder(count: number): number[] {
   const order: number[] = [];
   const seen = new Set<number>();
   for (let step = count; step >= 1; step = Math.floor(step / 2)) {
      for (let index = Math.floor(step / 2); index < count; index += step)
         if (!seen.has(index)) {
            seen.add(index);
            order.push(index);
         }
   }
   return order;
}

/**
 * Shows the frame under the pointer on a canvas over the paused video. The nearest prepared picture appears at once and
 * the exact frame replaces it. The video and playhead underneath stay where they are.
 */
export class Skimmer {
   readonly canvas = document.createElement("canvas");
   private readonly context = this.canvas.getContext("2d", { alpha: false })!;
   private readonly source: MediaSource;
   private readonly video: VideoPlayer;
   private readonly shape: StageShape;
   /** Small pictures across the timeline. */
   private readonly sheet: FilmSheet;
   /** Pictures at the size on screen, about one per px, from the stretches decoded last. */
   private sharp: FilmSheet | null = null;
   private readonly abort = new AbortController();
   private readonly keys: number[];
   private readonly frames: ArrayLike<number>;
   private mode: FeedMode = "encode";
   private config: VideoDecoderConfig | null = null;
   private ready = false;
   private exact: ExactFrames | null = null;
   private single: AbortController | null = null;
   private singleTimer = 0;
   private preparing: AbortController | null = null;
   private view: View | null = null;
   /** The frame under the pointer in source ticks, or null while not skimming. */
   private wanted: number | null = null;
   private shown: { ticks: number; exact: boolean } | null = null;
   private next: { frame: VideoFrame; ticks: number } | null = null;
   private painting = 0;
   private endHandover: (() => void) | null = null;
   private pointed: number | null = null;
   private readonly listeners = new Set<() => void>();
   /** Waiting for the first picture to fade in over the video. */
   private fading = false;

   constructor(source: MediaSource, video: VideoPlayer, { frames, keys }: SourceFrames) {
      this.source = source;
      this.video = video;
      this.frames = frames;
      this.keys = Array.from(keys, (time) => this.ticks(time));
      this.shape = stageShape(primaryVideo(source)!);
      this.sheet = new FilmSheet(this.shape, smallPicture);
      this.canvas.className = "skim-frame";
      this.canvas.setAttribute("aria-hidden", "true");
      // UI tests and the agent app read what is shown from the canvas, like the player's.
      Object.defineProperty(this.canvas, "skimmer", { value: this });
      void this.open();
   }

   dispose(): void {
      this.endHandover?.();
      this.abort.abort();
      this.preparing?.abort();
      this.dropExact();
      this.dropNext();
      cancelAnimationFrame(this.painting);
      this.canvas.remove();
   }

   /** The time under the pointer in seconds, or null while not skimming. */
   readonly time = (): number | null => this.pointed;

   readonly subscribe = (listener: () => void): (() => void) => {
      this.listeners.add(listener);
      return () => this.listeners.delete(listener);
   };

   /** Prepares pictures for the part of the timeline on screen. */
   prepare(view: View): void {
      this.view = view;
      if (!this.ready || view.width <= 0 || !this.keys.length) return;
      this.preparing?.abort();
      const control = new AbortController();
      this.preparing = control;
      const count = Math.max(1, Math.min(skimLimit, Math.floor(view.width / preparedSpacing)));
      const step = (view.end - view.start) / count;
      const times = new Set<number>();
      for (const index of spreadOrder(count)) {
         const key = this.keys[this.keyIndex(this.ticks(view.start + (index + 0.5) * step))]!;
         if (!this.sheet.has(key)) times.add(key);
      }
      if (!times.size) return;
      void readSingleFrames({
         url: this.url("skim", { times: [...times].join(","), height: 288 }),
         config: this.config,
         origin: this.source.clock.origin,
         signal: control.signal,
         onFrame: (ticks, frame) => {
            this.sheet.add(ticks, frame);
            this.showNearest();
         },
      }).catch(() => undefined);
   }

   /** Shows the frame nearest `time`, the one a click there would stop on. With `fades`, the first picture fades in over the video. */
   show(time: number, fades = false): void {
      this.endHandover?.();
      if (fades) this.fading = true;
      this.point(time);
      if (this.wanted === null) this.resize();
      const wanted = this.ticks(resolveFrameTime(this.frames, time, this.source.duration));
      if (wanted === this.wanted) return;
      this.wanted = wanted;
      this.showNearest();
      if (this.distance(this.shown?.exact ? this.shown.ticks : null) > 0 && this.distance(this.videoTicks()) > 0) this.requestExact(wanted);
      else this.stopExact();
   }

   /** Goes back to the video. */
   hide(): void {
      if (this.wanted === null || this.endHandover) return;
      this.stop();
      this.reveal(false);
   }

   /** Keeps the picture up after a click until the video shows that frame, so the old one never flashes. */
   handOver(): void {
      if (this.wanted === null) return;
      this.stop();
      if (!this.shown) return;
      const finish = () => {
         window.clearTimeout(timer);
         this.video.removeEventListener("seeked", finish);
         this.endHandover = null;
         this.reveal(false);
      };
      const timer = window.setTimeout(finish, handoverMs);
      this.video.addEventListener("seeked", finish);
      this.endHandover = finish;
   }

   private async open(): Promise<void> {
      const { mode, config } = await playbackMode(primaryVideo(this.source)!);
      if (this.abort.signal.aborted) return;
      this.useMode(mode, config);
   }

   private useMode(mode: FeedMode, config: VideoDecoderConfig | null): void {
      this.dropExact();
      this.mode = mode;
      this.config = config;
      this.ready = true;
      if (config)
         this.exact = new ExactFrames({
            config,
            origin: this.source.clock.origin,
            url: (from) => this.url("video", { from }),
            onFrame: (ticks, frame) => this.receive(ticks, frame),
            // The same fallback the player makes when the platform refuses the stored packets.
            onError: () => this.useMode("encode", null),
         });
      if (this.view) this.prepare(this.view);
   }

   private ticks(seconds: number): number {
      return ticksAt(this.source.clock, seconds);
   }

   private url(host: "video" | "skim", params: Record<string, string | number>): string {
      const query = new URLSearchParams({ mode: this.mode });
      for (const [name, value] of Object.entries(params)) query.set(name, String(value));
      return `media://${host}/${encodeURIComponent(this.source.id)}?${query}`;
   }

   /** The keyframe at or before `ticks`. */
   private keyIndex(ticks: number): number {
      return Math.max(0, lowerBound(this.keys, ticks, true) - 1);
   }

   private pxPerTick(): number {
      const { view } = this;
      return view ? view.width / Math.max(1, this.ticks(view.end) - this.ticks(view.start)) : 0;
   }

   private framePx(): number {
      return (this.pxPerTick() * this.ticks(this.source.duration)) / Math.max(1, this.frames.length);
   }

   /** Ticks from a picture to the wanted frame. */
   private distance(ticks: number | null | undefined): number {
      return ticks == null || this.wanted === null ? Infinity : Math.abs(ticks - this.wanted);
   }

   private videoTicks(): number | null {
      return this.video.readyState >= 2 && !this.video.seeking ? this.ticks(this.video.frameTime) : null;
   }

   private point(time: number | null): void {
      if (time === this.pointed) return;
      this.pointed = time;
      for (const listener of this.listeners) listener();
   }

   private stop(): void {
      this.point(null);
      this.wanted = null;
      this.fading = false;
      this.stopExact();
      this.dropNext();
   }

   private stopExact(): void {
      this.exact?.cancel();
      window.clearTimeout(this.singleTimer);
      this.single?.abort();
      this.single = null;
   }

   private dropExact(): void {
      this.stopExact();
      this.exact?.dispose();
      this.exact = null;
   }

   private dropNext(): void {
      this.next?.frame.close();
      this.next = null;
   }

   private requestExact(wanted: number): void {
      if (!this.ready) return;
      if (this.exact) {
         const index = this.keyIndex(wanted);
         const from = this.keys[index]!;
         const until = this.keys[index + 1] ?? Infinity;
         const end = Math.min(until, this.ticks(this.source.duration));
         return this.exact.request({ target: wanted, from, until, fill: (end - from) * this.pxPerTick() >= fillWidth, every: this.framePx() >= wantedFramePx });
      }
      this.stopExact();
      this.singleTimer = window.setTimeout(() => {
         const control = new AbortController();
         this.single = control;
         void readSingleFrames({
            url: this.url("skim", { times: wanted, exact: 1 }),
            config: null,
            origin: this.source.clock.origin,
            signal: control.signal,
            onFrame: (ticks, frame) => this.receive(ticks, frame),
         }).catch(() => undefined);
      }, exactRestMs);
   }

   /** Takes a full-size picture. The sheet keeps a small copy, so passing this spot again is instant. */
   private receive(ticks: number, frame: VideoFrame): void {
      const near = this.sheet.nearest(ticks);
      if (near === null || Math.abs(near - ticks) * this.pxPerTick() >= keptSpacing) this.sheet.add(ticks, frame);
      const sharp = this.sharp?.nearest(ticks) ?? null;
      if (sharp === null || ticks === this.wanted || Math.abs(sharp - ticks) * this.pxPerTick() >= 1) this.sharp?.add(ticks, frame);
      const best = Math.min(this.distance(this.next?.ticks), this.distance(this.videoTicks()));
      const current = this.distance(this.shown?.ticks);
      if (this.distance(ticks) >= best || this.distance(ticks) > current || (this.distance(ticks) === current && this.shown?.exact)) return;
      this.dropNext();
      this.next = { frame: frame.clone(), ticks };
      this.painting ||= requestAnimationFrame(() => this.paint());
   }

   private paint(): void {
      this.painting = 0;
      const { next } = this;
      if (!next || this.wanted === null) return this.dropNext();
      this.next = null;
      drawUpright(this.context, next.frame, this.shape.turn, this.canvas);
      next.frame.close();
      this.shown = { ticks: next.ticks, exact: true };
      this.reveal(true);
   }

   /** Picks the closest picture on hand: the one on the canvas, a small prepared one, or the video itself. */
   private showNearest(): void {
      if (this.wanted === null) return;
      const sharp = this.sharp?.nearest(this.wanted) ?? null;
      const close = this.distance(sharp) * this.pxPerTick() <= keptSpacing;
      const near = close ? sharp : this.sheet.nearest(this.wanted);
      const kept = this.distance(this.shown?.ticks);
      const video = this.distance(this.videoTicks());
      if (video <= kept && video <= this.distance(near)) {
         this.shown = null;
         return this.reveal(false);
      }
      // A sharp picture a few px off beats a small one that is closer.
      const slack = this.shown?.exact && !close ? keptSpacing / Math.max(this.pxPerTick(), Number.EPSILON) : 0;
      if (near === null || kept <= this.distance(near) + slack) return;
      (close ? this.sharp! : this.sheet).draw(near, this.context);
      this.shown = { ticks: near, exact: close };
      this.reveal(true);
   }

   private reveal(visible: boolean): void {
      if (!visible) this.shown = null;
      this.canvas.classList.toggle("showing", visible);
      // Later pictures land on the same canvas, so skimming carries on under the fade. Back at the playhead's frame there is nothing to fade.
      if (!visible) this.canvas.classList.remove("fade-in");
      else if (this.fading) this.canvas.classList.add("fade-in");
      this.fading = false;
   }

   /** Matches the canvas to the size on screen. Resizing clears it, so this only runs before a picture is drawn. */
   private resize(): void {
      const ratio = window.devicePixelRatio || 1;
      const scale = Math.min(1, (this.canvas.clientWidth * ratio) / this.shape.width, (this.canvas.clientHeight * ratio) / this.shape.height);
      const width = Math.max(1, Math.round(this.shape.width * scale));
      const height = Math.max(1, Math.round(this.shape.height * scale));
      if (this.canvas.width === width && this.canvas.height === height) return;
      this.canvas.width = width;
      this.canvas.height = height;
      this.sharp = new FilmSheet(this.shape, { pixels: width * height, sheets: 1 });
      this.shown = null;
   }
}
