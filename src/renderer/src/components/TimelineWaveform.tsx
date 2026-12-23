import { useLayoutEffect, useRef } from "react";
import type { Clip } from "../../../shared/types";
import { clipColor } from "../editor/colors";
import type { Waveform } from "../lib/waveform";
import type { WaveformView, WaveformWindow } from "../lib/waveform-renderer";

/** The audio of one clip, drawn inside it so both animate as one. A clip on its way out keeps the picture it had. */
export function LiftedWaveform({ waveform, clip, leaving = false }: { waveform: Waveform; clip: Clip; leaving?: boolean }) {
   const canvas = useRef<HTMLCanvasElement>(null);
   useLayoutEffect(() => waveform.lift(clip, canvas.current!, !leaving), [waveform, clip, leaving]);
   return <canvas ref={canvas} className="lifted-waveform" aria-hidden="true" />;
}

// Peak reduction and drawing run in a worker, so React only sends geometry when it changes.
export function TimelineWaveform({
   waveform,
   clips,
   from,
   to,
   width,
   dragging,
   drawEdge,
   duration,
   selectedId,
}: {
   selectedId: string | null;
   duration: number;
   waveform: Waveform;
   clips: Clip[];
   from: number;
   to: number;
   width: number;
   dragging: { id: string; side: "start" | "end" } | null;
   drawEdge: number;
}) {
   const container = useRef<HTMLDivElement>(null);
   const ratio = window.devicePixelRatio || 1;
   const pixelsPerSecond = width / (to - from);
   const px = pixelsPerSecond * ratio;
   // Room on both sides keeps the edges filled while a pan or zoom waits for the next picture.
   const margin = Math.round(width * ratio * 0.25);
   const first = Math.floor(from * px) - margin;
   const columns = Math.ceil(width * ratio) + 2 * margin + 1;
   const inset = (2 * ratio) / px;
   const corner = 11 * ratio;
   const shapes = clips.flatMap((clip, index) => {
      const side = dragging?.id === clip.id ? dragging.side : null;
      // Starts under the outline, so it never shows past the clip's rounded corners.
      const from = (side === "start" ? drawEdge : clip.start) + inset;
      const to = (side === "end" ? drawEdge : clip.end) - inset;
      if (to <= from || (!side && (to * px < first || from * px > first + columns))) return [];
      // A dragged side is drawn up to its neighbor and cut at the handle, so the audio keeps up with the pointer.
      const reach = {
         from: side === "start" ? (clips[index - 1]?.end ?? 0) : from,
         to: side === "end" ? (clips[index + 1]?.start ?? duration) : to,
      };
      return [{ clip, side, from, to, reach }];
   });
   const view: WaveformView = {
      start: first,
      pixelsPerSecond: px,
      width: columns,
      height: Math.round(36 * ratio),
      reducedMotion: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
      bands: shapes.flatMap(({ clip, side, reach }) => {
         const start = Math.max(first / px, reach.from);
         const end = Math.min((first + columns) / px, reach.to);
         if (end <= start) return [];
         return [
            {
               id: clip.id,
               from: start,
               to: end,
               left: start * px - first,
               width: (end - start) * px,
               corners: [start === reach.from && side !== "start" ? corner : 0, end === reach.to && side !== "end" ? corner : 0],
               color: `oklch(from ${clipColor(clip.color)} var(${clip.id === selectedId ? "--clip-wave-selected" : "--clip-wave"}))`,
               // Keep the reveal visible when hours of recording fit on screen.
               fadeSeconds: (32 * ratio) / px,
            },
         ];
      }),
   };
   const place: WaveformWindow = {
      from,
      pixelsPerSecond,
      width,
      clips: shapes.map(({ clip, from, to }) => ({ id: clip.id, from, to, corners: [corner, corner] })),
   };
   const latest = useRef({ view, window: place });
   latest.current = { view, window: place };
   useLayoutEffect(() => waveform.attach(container.current!, latest.current.view, latest.current.window), [waveform]);
   useLayoutEffect(() => waveform.update(latest.current.view, latest.current.window));
   return <div ref={container} className="clip-waveform" aria-hidden="true" />;
}
