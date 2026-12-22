import type { RefObject } from "react";
import { formatTime } from "../../../shared/time";
import { pointerSmoothingMs, useSmoothValue } from "../lib/motion";
import type { PlaybackClock } from "../playback/clock";
import { useClock } from "../playback/clock";

// Playback re-renders only this leaf. While a handle is dragged, it mirrors the drag follower so the playhead and moving edge stay aligned.
export function TimelinePlayhead({
   clock,
   duration,
   frameStep,
   playing,
   drawnStart,
   drawnLength,
   dragging,
   dragBoundary,
   dragKey,
   dragMoved,
   scrubbingRef,
   dragRef,
}: {
   clock: PlaybackClock;
   duration: number;
   frameStep: number;
   playing: boolean;
   drawnStart: number;
   drawnLength: number;
   dragging: boolean;
   dragBoundary: number | null;
   dragKey: string | null;
   dragMoved: boolean;
   scrubbingRef: RefObject<number | null>;
   dragRef: RefObject<object | null>;
}) {
   const time = useClock(clock);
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
   return (
      <>
         {drawTime >= drawnStart && drawTime <= drawnStart + drawnLength && (
            <div className="playhead" data-trimming={dragging && dragMoved} style={{ left: `${((drawTime - drawnStart) / drawnLength) * 100}%` }}>
               <span />
               <i />
            </div>
         )}
         <div className="timeline-time" aria-label="Playback time">
            <time>{formatTime(time)}</time>
            <span>/</span>
            <time>{formatTime(duration)}</time>
         </div>
      </>
   );
}
