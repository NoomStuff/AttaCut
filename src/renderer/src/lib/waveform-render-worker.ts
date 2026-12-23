import { createWaveformData, drawWaveformDataBand, fillWaveformData, waveformDuration } from "./waveform-data";
import type { WaveformBand, WaveformMessage, WaveformPicture, WaveformView } from "./waveform-renderer";
import { WaveformReveal } from "./waveform-reveal";

const port = globalThis as unknown as {
   onmessage: (event: MessageEvent<WaveformMessage>) => void;
   postMessage: (picture: WaveformPicture, transfer: Transferable[]) => void;
};
let waveform: ReturnType<typeof createWaveformData> | null = null;
const views = new Map<number, { canvas: OffscreenCanvas; context: OffscreenCanvasRenderingContext2D; view: WaveformView; dirty: boolean }>();
let frame: number | undefined;
let soon: ReturnType<typeof setTimeout> | undefined;
const reveal = new WaveformReveal();
let paintedSeconds = -1;
let priorityBands: { from: number; to: number; reveal: WaveformReveal }[] = [];
let paintedPriority = "";
/** The same length as the clip's own fade in Timeline.css. */
const tintMs = 160;
/** Each clip's color, and the one it is fading from. */
const tints = new Map<string, { color: string; from: string | null; start: number }>();

/** Clips change color when they become highlighted. Pruned to the clips on screen, so one that scrolls in starts in its own color. */
function retint(bands: WaveformBand[], now: number, reducedMotion: boolean): void {
   const seen = new Set(bands.map((band) => band.id));
   for (const id of tints.keys()) if (!seen.has(id)) tints.delete(id);
   for (const { id, color } of bands) {
      const tint = tints.get(id);
      if (!tint) tints.set(id, { color, from: null, start: now });
      else if (tint.color !== color) tints.set(id, { color, from: reducedMotion ? null : tintAt(id, now), start: now });
   }
}
function tintAt(id: string, now: number): string {
   const { color, from, start } = tints.get(id)!;
   const left = 1 - (now - start) / tintMs;
   if (!from || left <= 0) return color;
   return `color-mix(in oklab, ${color}, ${from} ${(Math.min(1, left) ** 2 * 100).toFixed(1)}%)`;
}

function schedule(): void {
   // Follow display frames just like the clip geometry. A 33ms timer limited the
   // waveform to 30fps and left it behind the timeline throughout zooms and pans.
   if (frame === undefined && views.size) frame = requestAnimationFrame(paint);
}
/** A moved timeline is waiting for its picture, so it skips the wait for a display frame. Views that arrive together share one. */
function scheduleSoon(): void {
   soon ??= setTimeout(paint);
}
function paint(): void {
   if (frame !== undefined) cancelAnimationFrame(frame);
   clearTimeout(soon);
   frame = soon = undefined;
   if (!waveform) return;
   const reducedMotion = [...views.values()].every((entry) => entry.view.reducedMotion);
   const { seconds, active } = reveal.frame(performance.now(), reducedMotion);
   priorityBands = priorityBands.filter((band) => band.to > seconds);
   const priorityFrames = priorityBands.map((band) => ({ ...band, frame: band.reveal.frame(performance.now(), reducedMotion) }));
   const priorityActive = priorityFrames.some((band) => band.frame.active);
   const prioritySignature = JSON.stringify(priorityFrames.map((band) => [band.from, band.frame.seconds, band.frame.active]));
   const priorityChanged = prioritySignature !== paintedPriority;
   paintedPriority = prioritySignature;
   const now = performance.now();
   const tinting = [...tints.values()].some((tint) => tint.from);
   for (const tint of tints.values()) if (now - tint.start >= tintMs) tint.from = null;
   const before = paintedSeconds;
   paintedSeconds = seconds;
   for (const [id, entry] of views) {
      if (!entry.dirty && !tinting && before === seconds && !priorityChanged) continue;
      entry.dirty = false;
      const { canvas, context, view } = entry;
      if (canvas.width !== view.width) canvas.width = view.width;
      if (canvas.height !== view.height) canvas.height = view.height;
      context.clearRect(0, 0, view.width, view.height);
      const draw = (band: WaveformBand, from: number, to: number, revealedSeconds: number, fadeSeconds = band.fadeSeconds) => {
         if (to <= from || revealedSeconds <= from) return;
         const scale = view.pixelsPerSecond;
         const left = band.left + (from - band.from) * scale;
         const right = left + (to - from) * scale;
         const first = Math.floor(left);
         const width = Math.ceil(right) - first;
         context.save();
         context.beginPath();
         const start = from === band.from ? band.corners[0] : 0;
         const end = to === band.to ? band.corners[1] : 0;
         context.roundRect(left, 0, right - left, view.height, [start, end, end, start]);
         context.clip();
         context.translate(first, 0);
         drawWaveformDataBand({
            context,
            waveform: waveform!,
            color: tintAt(band.id, now),
            from: (view.start + first) / scale,
            to: (view.start + first + width) / scale,
            width,
            fadeSeconds,
            height: view.height,
            revealedSeconds,
            alpha: 0.55,
         });
         context.restore();
      };
      // The frontier fade shows decoding moving. Once it stalls, or a region read already
      // covers what lies past it, a fade there would linger as a faded gap.
      const covered = priorityFrames.some((range) => range.from <= seconds && range.frame.seconds > seconds);
      for (const band of view.bands) {
         draw(band, band.from, band.to, seconds, active && !covered ? band.fadeSeconds : 0);
         for (const range of priorityFrames) {
            draw(band, Math.max(band.from, range.from, seconds), Math.min(band.to, range.to), range.frame.seconds, range.frame.active ? band.fadeSeconds : 0);
         }
      }
      const bitmap = canvas.transferToImageBitmap();
      port.postMessage({ id, view, bitmap, audio: seconds > 0 || priorityFrames.length > 0 }, [bitmap]);
   }
   if (active || priorityActive || tinting) schedule();
}

port.onmessage = ({ data: message }) => {
   if (message.type === "init") waveform = createWaveformData(message.duration);
   else if (message.type === "peaks" && waveform) {
      fillWaveformData(waveform.levels, message.offset, message.peaks);
      const rate = waveform.levels[0]!.rate;
      const from = message.offset / rate;
      const to = (message.offset + message.peaks.length / 3) / rate;
      if (message.priority) {
         let range = priorityBands.find((range) => range.from <= from && range.to + 1 / rate >= from);
         if (!range) {
            range = { from, to, reveal: new WaveformReveal(from) };
            priorityBands.push(range);
            if (priorityBands.length > 128) priorityBands.shift();
         }
         range.to = Math.max(range.to, to);
         range.reveal.retarget(range.to, performance.now());
      } else {
         waveform.filled = (message.offset + message.peaks.length / 3) / waveform.levels[0]!.down.length;
         const seconds = waveform.filled * waveformDuration(waveform);
         if (message.instant) reveal.jump(seconds);
         else reveal.retarget(seconds, performance.now());
      }
      for (const entry of views.values()) entry.dirty = true;
   } else if (message.type === "complete" && waveform) {
      waveform.filled = 1;
      reveal.retarget(waveformDuration(waveform), performance.now());
   } else if (message.type === "view") {
      retint(message.view.bands, performance.now(), !!message.view.reducedMotion);
      const entry = views.get(message.id);
      if (entry) {
         entry.view = message.view;
         entry.dirty = true;
      } else {
         // Keep this tiny strip in software. GPU-backed worker canvases compete with
         // video compositing; the 1,000-clip benchmark catches the resulting frame drops.
         const canvas = new OffscreenCanvas(message.view.width, message.view.height);
         const context = canvas.getContext("2d", { willReadFrequently: true });
         if (context) views.set(message.id, { canvas, context, view: message.view, dirty: true });
      }
      return scheduleSoon();
   } else if (message.type === "remove") views.delete(message.id);
   schedule();
};
