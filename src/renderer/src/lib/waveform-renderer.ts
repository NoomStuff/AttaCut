import type { Clip } from "../../../shared/types";
import { cutToClips } from "./waveform-cut";

/** One picture of the waveform. Everything is in device pixels, on a grid that starts at the start of the video. */
export interface WaveformView {
   /** The first pixel column drawn. Whole numbers keep each column on the same slice of audio while panning. */
   start: number;
   pixelsPerSecond: number;
   width: number;
   height: number;
   bands: WaveformBand[];
   reducedMotion?: boolean;
}
interface ClipShape {
   /** The clip's id. */
   id: string;
   from: number;
   to: number;
   /** Corner radii in device pixels at the start and end, so loud audio stays inside a rounded clip. */
   corners: [number, number];
}
export interface WaveformBand extends ClipShape {
   left: number;
   width: number;
   color: string;
   fadeSeconds: number;
}
export type WaveformMessage =
   | { type: "init"; duration: number }
   | { type: "peaks"; offset: number; peaks: Uint8Array; priority?: boolean; instant?: boolean }
   | { type: "complete" }
   | { type: "view"; id: number; view: WaveformView }
   | { type: "remove"; id: number };
export interface WaveformPicture {
   id: number;
   view: WaveformView;
   bitmap: ImageBitmap;
   /** False until some audio has been read, so the picture is blank. */
   audio: boolean;
}
/** The part of the timeline on screen, in seconds and CSS pixels. */
export interface WaveformWindow {
   from: number;
   pixelsPerSecond: number;
   width: number;
   /** The clips as they are now. During a drag the picture reaches past them. */
   clips: ClipShape[];
}
/** A clip that carries its own picture while it enters, so one animation moves the clip and its audio together. */
interface Lifted {
   clip: Clip;
   canvas: HTMLCanvasElement;
}
interface Mounted {
   id: number;
   view: WaveformView;
   signature: string;
   window: WaveformWindow;
}

/** Peaks and pixels belong to a worker. React only holds this stable handle, which keeps its canvas so a returning video has its waveform at once. */
export class WaveformRenderer {
   private worker = new Worker(new URL("./waveform-render-worker.ts", import.meta.url), { type: "module" });
   private sequence = 0;
   private canvas = document.createElement("canvas");
   private context = this.canvas.getContext("bitmaprenderer")!;
   private mounted: Mounted | null = null;
   private shown: WaveformView | null = null;
   private observer: MutationObserver;
   private colors = new Map<string, string>();
   private audible = false;
   private readonly lifted = new Map<string, Lifted>();
   constructor(duration: number, failed: () => void) {
      this.worker.onerror = () => failed();
      this.worker.onmessage = ({ data }: MessageEvent<WaveformPicture>) => this.show(data);
      this.send({ type: "init", duration });
      this.observer = new MutationObserver(() => {
         this.colors.clear();
         this.sendView();
      });
      this.observer.observe(document.documentElement, { attributes: true, attributeFilter: ["style", "data-theme"] });
   }
   private send(message: WaveformMessage, transfer: Transferable[] = []): void {
      this.worker.postMessage(message, transfer);
   }
   append(offset: number, peaks: Uint8Array, { priority = false, instant = false } = {}): void {
      // IPC owns this view exclusively; move its storage rather than copying it again.
      this.send({ type: "peaks", offset, peaks, priority, instant }, [peaks.buffer as ArrayBuffer]);
   }
   complete(): void {
      this.send({ type: "complete" });
   }
   private resolveView(view: WaveformView): WaveformView {
      return {
         ...view,
         bands: view.bands.map((band) => {
            let color = this.colors.get(band.color);
            if (!color) {
               this.canvas.style.color = band.color;
               color = getComputedStyle(this.canvas).color;
               this.colors.set(band.color, color);
            }
            return { ...band, color };
         }),
      };
   }
   private sendView(): void {
      if (this.mounted) this.send({ type: "view", id: this.mounted.id, view: this.resolveView(this.mounted.view) });
   }
   attach(container: HTMLElement, view: WaveformView, window: WaveformWindow): () => void {
      const mounted = { id: ++this.sequence, view, signature: JSON.stringify(view), window };
      this.mounted = mounted;
      container.append(this.canvas);
      this.place();
      this.sendView();
      return () => {
         this.send({ type: "remove", id: mounted.id });
         if (this.mounted !== mounted) return;
         this.mounted = null;
         this.canvas.remove();
      };
   }
   update(view: WaveformView, window: WaveformWindow): void {
      if (!this.mounted) return;
      this.mounted.window = window;
      this.place();
      const signature = JSON.stringify(view);
      if (this.mounted.signature === signature) return;
      this.mounted.signature = signature;
      this.mounted.view = view;
      this.sendView();
   }
   private show({ id, view, bitmap, audio }: WaveformPicture): void {
      if (this.mounted?.id !== id) return bitmap.close();
      const { canvas } = this;
      if (canvas.width !== view.width) canvas.width = view.width;
      if (canvas.height !== view.height) canvas.height = view.height;
      this.context.transferFromImageBitmap(bitmap);
      this.shown = view;
      for (const lifted of this.lifted.values()) this.copy(lifted);
      this.place();
      if (audio && !this.audible) {
         this.audible = true;
         if (!view.reducedMotion) canvas.animate({ opacity: [0, 1] }, { duration: 280, easing: "ease-out" });
      }
   }
   /**
    * Copies a clip's audio onto a canvas inside the clip. With `follow`, the clip also leaves the shared picture and its
    * canvas takes every new one until the returned function puts it back.
    */
   lift(clip: Clip, canvas: HTMLCanvasElement, follow: boolean): () => void {
      const lifted = { clip, canvas };
      this.copy(lifted, !follow);
      if (!follow) return () => {};
      this.lifted.set(clip.id, lifted);
      this.place();
      return () => {
         if (this.lifted.get(clip.id) === lifted) this.lifted.delete(clip.id);
         this.place();
      };
   }
   private copy({ clip, canvas }: Lifted, part = false): void {
      const { shown } = this;
      const band = shown?.bands.find((band) => band.id === clip.id);
      if (!shown || !band) return;
      // What leaves can be a part of the clip that was drawn.
      const x = (seconds: number) => seconds * shown.pixelsPerSecond - shown.start;
      const left = Math.floor(part ? Math.max(band.left, x(clip.start)) : band.left);
      const right = band.left + band.width;
      const width = Math.ceil(part ? Math.min(right, x(clip.end)) : right) - left;
      if (width <= 0) return;
      canvas.width = width;
      canvas.height = shown.height;
      canvas.getContext("2d")!.drawImage(this.canvas, left, 0, width, shown.height, 0, 0, width, shown.height);
      // Placed by share of the clip, so it stays put when the timeline zooms. The clip's end border is outside its content box.
      const length = clip.end - clip.start;
      const share = (seconds: number) => `calc((100% + 1px) * ${seconds / length})`;
      canvas.style.left = share((shown.start + left) / shown.pixelsPerSecond - clip.start);
      canvas.style.width = share(width / shown.pixelsPerSecond);
   }
   /** Pictures arrive a frame late, so the last one is moved and stretched to where the clips are now. */
   private place(): void {
      const { canvas, shown, mounted } = this;
      if (!shown || !mounted) return;
      const { from, pixelsPerSecond } = mounted.window;
      const ratio = devicePixelRatio || 1;
      const scale = (pixelsPerSecond * ratio) / shown.pixelsPerSecond;
      const settled = Math.abs(scale - 1) < 1e-6;
      const left = shown.start * scale - from * pixelsPerSecond * ratio;
      canvas.style.width = `${shown.width / ratio}px`;
      canvas.style.transform = `translateX(${(settled ? Math.round(left) : left) / ratio}px) scaleX(${settled ? 1 : scale})`;
      canvas.parentElement!.style.clipPath =
         cutToClips(
            shown,
            this.lifted.size ? { ...mounted.window, clips: mounted.window.clips.filter(({ id }) => !this.lifted.has(id)) } : mounted.window,
            ratio
         ) ?? "";
   }
   dispose(): void {
      this.observer.disconnect();
      this.mounted = null;
      this.worker.terminate();
   }
}
