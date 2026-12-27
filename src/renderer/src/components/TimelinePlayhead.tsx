import { useState, useSyncExternalStore, type RefObject } from "react";
import { clamp, formatTime } from "../../../shared/time";
import type { Clip } from "../../../shared/types";
import type { FrameGrid } from "../editor/frameGrid";
import { frameSettle, restingTime } from "../editor/timelineView";
import { pointerSmoothingMs, useSmoothValue } from "../lib/motion";
import type { PlaybackClock } from "../playback/clock";
import { useClock } from "../playback/clock";

// Playback re-renders only this leaf. While a handle is dragged, it mirrors the drag follower so the playhead and moving edge stay aligned.
export function TimelinePlayhead({
   clock,
   clips,
   frames,
   duration,
   frameStep,
   playing,
   drawnStart,
   drawnLength,
   dragging,
   dragBoundary,
   dragKey,
   dragSide,
   dragMoved,
   pxPerSecond,
   scrubbingRef,
   dragRef,
}: {
   clock: PlaybackClock;
   clips: Clip[];
   frames: FrameGrid;
   duration: number;
   frameStep: number;
   playing: boolean;
   drawnStart: number;
   drawnLength: number;
   dragging: boolean;
   dragBoundary: number | null;
   dragKey: string | null;
   dragSide: "start" | "end" | null;
   dragMoved: boolean;
   pxPerSecond: number;
   scrubbingRef: RefObject<number | null>;
   dragRef: RefObject<object | null>;
}) {
   const time = useClock(clock);
   const resolved = useSyncExternalStore(clock.subscribe, clock.getResolved);
   // How far the frame on screen starts from the playhead: at a clip's end that is the frame before it.
   const [frameOffset, setFrameOffset] = useState(0);
   // Until the frame is known the last offset holds, so the band doesn't jump twice.
   if (resolved !== null && resolved - time !== frameOffset) setFrameOffset(resolved - time);
   // Refs are read during render, which stays fresh because every clock change re-renders this leaf.
   const pointerDriven = scrubbingRef.current !== null || dragRef.current !== null;
   // Zooming in eases the line onto the start of the frame it shows, so it's already in place once frames can be told apart.
   const settle = playing || dragging ? 0 : frameSettle(drawnLength, frameStep);
   const motion = {
      ...(pointerDriven ? { follow: pointerSmoothingMs } : { duration: 170 }),
      key: dragging && dragKey ? "drag:" + dragKey : "idle",
   };
   const drawTime = useSmoothValue(dragging ? (dragBoundary ?? 0) : time, {
      ...motion,
      // During playback the playhead snaps to the clock, since a gliding playhead would land after the content it points at.
      snap: () => playing || dragging,
      // Small jumps snap too, unless a seek asks to glide or frames can be told apart.
      ...(!pointerDriven && settle === 0 && { jump: Math.max(frameStep * 1.5, 0.05), glide: clock.getGlide }),
   });
   // The playhead can also rest on a frame's end, still showing that frame. It stays there when an undo moves the clip's end away.
   const atEnd = (frameOffset < 0 && clips.some((clip) => clip.end === time)) || frames.endsAt(time, resolved);
   // The first frame also shows during the sound before it, which has its own place to rest.
   const shown = resolved === null || time < frames.first ? frames.nearest(time) : resolved;
   const target = time + (settle > 0 && !atEnd ? restingTime(time, shown, frameStep, frames.last, duration) - time : 0);
   const pastLast = !dragSide && target > frames.last;
   const endsHere = dragSide ? dragSide === "end" : atEnd || pastLast;
   const inFrame = endsHere ? frames.step(target, -1) : target;
   // The band's edges are measured from the line and move like it, so all three arrive together. Playback folds the band into the line.
   const lineTime = drawTime + useSmoothValue(target - time, motion) * settle;
   const frameStart = lineTime + useSmoothValue(playing ? 0 : frames.start(inFrame) - target, motion);
   const frameEnd = lineTime + useSmoothValue(playing ? 0 : frames.end(inFrame) - target, motion);
   const frameOpacity = useSmoothValue(playing ? 0 : 1, { duration: 170 }) * clamp((frameStep * pxPerSecond - 18) / 16, 0, 1);
   const percent = (seconds: number) => `${((seconds - drawnStart) / drawnLength) * 100}%`;
   return (
      <>
         {frameOpacity > 0 && frameEnd > drawnStart && frameStart < drawnStart + drawnLength && (
            <div
               className="playhead-frame"
               data-before={endsHere || undefined}
               style={{ left: percent(frameStart), width: `${((frameEnd - frameStart) / drawnLength) * 100}%`, opacity: frameOpacity }}
            />
         )}
         {lineTime >= drawnStart && lineTime <= drawnStart + drawnLength && (
            <div className="playhead" data-trimming={dragging && dragMoved} style={{ left: percent(lineTime) }}>
               <span />
               <i />
            </div>
         )}
         <div className="timeline-time" aria-label="Playback time">
            <time>{formatTime(settle === 1 ? target : time)}</time>
            <span>/</span>
            <time>{formatTime(duration)}</time>
         </div>
      </>
   );
}
