import { useState, useSyncExternalStore, type RefObject } from "react";
import { clamp, formatTime } from "../../../shared/time";
import type { Clip } from "../../../shared/types";
import { frameSettle, restingTime } from "../editor/timelineView";
import { pointerSmoothingMs, useSmoothValue } from "../lib/motion";
import type { PlaybackClock } from "../playback/clock";
import { useClock } from "../playback/clock";

// Playback re-renders only this leaf. While a handle is dragged, it mirrors the drag follower so the playhead and moving edge stay aligned.
export function TimelinePlayhead({
   clock,
   clips,
   lastFrame,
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
   lastFrame: number;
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
   // During playback the playhead snaps to the clock, since a gliding playhead would land after the content it points at.
   // Small jumps snap too, so frame stepping stays 1:1, unless a seek asks to glide.
   const drawTime = useSmoothValue(dragging ? (dragBoundary ?? 0) : time, {
      ...(dragging
         ? { snap: () => true }
         : {
              ...(pointerDriven ? { follow: pointerSmoothingMs } : { duration: 170, jump: Math.max(frameStep * 1.5, 0.05), glide: clock.getGlide }),
              snap: () => playing,
           }),
      key: dragging && dragKey ? "drag:" + dragKey : (scrubbingRef.current ?? "idle"),
   });
   // Zooming in eases the line onto the start of the frame it shows, so it's already in place once frames can be told apart.
   // A clip's end is a place of its own: the frame shown there is the one before it.
   const settle = playing || dragging ? 0 : frameSettle(drawnLength, frameStep);
   const atEnd = frameOffset < 0 && clips.some((clip) => clip.end === time);
   const toFrame = settle > 0 && !atEnd ? restingTime(time, resolved ?? Math.round(time / frameStep) * frameStep, frameStep, lastFrame, duration) - time : 0;
   const lineTime = drawTime + toFrame * settle;
   const pastLast = !dragSide && time + toFrame > lastFrame;
   const endsHere = dragSide ? dragSide === "end" : atEnd || pastLast;
   const frameStart = pastLast || (endsHere && lineTime > lastFrame + frameStep / 2) ? lastFrame : endsHere ? lineTime - frameStep : lineTime;
   const frameEnd = frameStart >= lastFrame - frameStep / 2 ? duration : frameStart + frameStep;
   const frameOpacity = playing ? 0 : clamp((frameStep * pxPerSecond - 18) / 16, 0, 1);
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
            <time>{formatTime(settle === 1 ? time + toFrame : time)}</time>
            <span>/</span>
            <time>{formatTime(duration)}</time>
         </div>
      </>
   );
}
