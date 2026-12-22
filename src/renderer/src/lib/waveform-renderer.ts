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
export interface ClipShape {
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
interface Entry {
   id: number;
   view: WaveformView;
   signature: string;
   window: WaveformWindow;
   context: ImageBitmapRenderingContext;
   shown: WaveformView | null;
}

/** Peaks and pixels belong to a worker. React only holds this stable handle. */
export class WaveformRenderer {
   private worker = new Worker(new URL("./waveform-render-worker.ts", import.meta.url), { type: "module" });
   private sequence = 0;
   private views = new Map<HTMLCanvasElement, Entry>();
   private observer: MutationObserver;
   private colors = new Map<string, string>();
   private audible = false;
   constructor(duration: number, failed: () => void) {
      this.worker.onerror = () => failed();
      this.worker.onmessage = ({ data }: MessageEvent<WaveformPicture>) => this.show(data);
      this.send({ type: "init", duration });
      this.observer = new MutationObserver(() => {
         this.colors.clear();
         for (const [canvas, entry] of this.views) {
            this.sendView(canvas, entry);
         }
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
   private resolveView(canvas: HTMLCanvasElement, view: WaveformView): WaveformView {
      return {
         ...view,
         bands: view.bands.map((band) => {
            let color = this.colors.get(band.color);
            if (!color) {
               canvas.style.color = band.color;
               color = getComputedStyle(canvas).color;
               this.colors.set(band.color, color);
            }
            return { ...band, color };
         }),
      };
   }
   private sendView(canvas: HTMLCanvasElement, entry: Entry): void {
      this.send({ type: "view", id: entry.id, view: this.resolveView(canvas, entry.view) });
   }
   attach(canvas: HTMLCanvasElement, view: WaveformView, window: WaveformWindow): () => void {
      const entry: Entry = {
         id: ++this.sequence,
         view,
         signature: JSON.stringify(view),
         window,
         context: canvas.getContext("bitmaprenderer")!,
         shown: null,
      };
      this.views.set(canvas, entry);
      this.sendView(canvas, entry);
      return () => {
         this.views.delete(canvas);
         this.send({ type: "remove", id: entry.id });
      };
   }
   update(canvas: HTMLCanvasElement, view: WaveformView, window: WaveformWindow): void {
      const entry = this.views.get(canvas);
      if (!entry) return;
      entry.window = window;
      this.place(canvas, entry);
      const signature = JSON.stringify(view);
      if (entry.signature === signature) return;
      entry.signature = signature;
      entry.view = view;
      this.sendView(canvas, entry);
   }
   private show({ id, view, bitmap, audio }: WaveformPicture): void {
      const found = [...this.views].find(([, entry]) => entry.id === id);
      if (!found) return bitmap.close();
      const [canvas, entry] = found;
      if (canvas.width !== view.width) canvas.width = view.width;
      if (canvas.height !== view.height) canvas.height = view.height;
      entry.context.transferFromImageBitmap(bitmap);
      entry.shown = view;
      this.place(canvas, entry);
      // A finished waveform is drawn at once when its video returns. A new one fades in with its first audio.
      if (audio && !this.audible) {
         this.audible = true;
         if (!view.reducedMotion) canvas.animate({ opacity: [0, 1] }, { duration: 280, easing: "ease-out" });
      }
   }
   /** Pictures arrive a frame late, so the last one is moved and stretched to where the clips are now. */
   private place(canvas: HTMLCanvasElement, { shown, window }: Entry): void {
      if (!shown) return;
      const { from, pixelsPerSecond } = window;
      const ratio = devicePixelRatio || 1;
      const scale = (pixelsPerSecond * ratio) / shown.pixelsPerSecond;
      const settled = Math.abs(scale - 1) < 1e-6;
      const left = shown.start * scale - from * pixelsPerSecond * ratio;
      canvas.style.width = `${shown.width / ratio}px`;
      canvas.style.transform = `translateX(${(settled ? Math.round(left) : left) / ratio}px) scaleX(${settled ? 1 : scale})`;
      canvas.parentElement!.style.clipPath = cutToClips(shown, window, ratio) ?? "";
   }
   dispose(): void {
      this.observer.disconnect();
      this.views.clear();
      this.worker.terminate();
   }
}
