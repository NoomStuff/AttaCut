import { useMemo, useRef, useSyncExternalStore } from "react";
import type { CSSProperties, RefObject } from "react";
import type { Clip } from "../../../shared/types";
import { clipColor } from "../editor/colors";
import type { FrameGrid } from "../editor/frameGrid";
import type { OverviewHold } from "../editor/timelineView";
import { useClock } from "../playback/clock";
import type { PlaybackClock } from "../playback/clock";
import "./TimelineOverview.css";

/** Marks the frame on screen, so it stays still while the playhead moves from one side of a frame to the other. */
function OverviewPlayhead({ clock, frames, duration }: { clock: PlaybackClock; frames: FrameGrid; duration: number }) {
   const time = useClock(clock);
   const shown = useSyncExternalStore(clock.subscribe, clock.getResolved);
   return <span className="overview-playhead" style={{ left: percent(shown !== null && frames.endsAt(time, shown) ? shown : time, duration) }} />;
}

const minimumFrameWidth = 10;
const percent = (time: number, duration: number) => `${(time / duration) * 100}%`;

/** The whole video below a zoomed-in timeline, with a frame around the part in view. Dragging the frame moves the view. */
export function TimelineOverview({
   clips,
   clock,
   frames,
   duration,
   start,
   length,
   hold,
   onMove,
}: {
   clips: readonly Clip[];
   clock: PlaybackClock;
   frames: FrameGrid;
   duration: number;
   start: number;
   length: number;
   /** Set during a drag, so zooming keeps the frame under the pointer and playback doesn't pull the view back to the playhead. */
   hold: RefObject<OverviewHold | null>;
   onMove: () => void;
}) {
   const frame = useRef<HTMLSpanElement>(null);
   const shown = length < duration - 0.001;
   // Zooming redraws the frame on every step, the clips behind it only change with an edit.
   const track = useMemo(
      () => (
         <div className="overview-track">
            {clips.map((clip) => (
               <i
                  key={clip.id}
                  style={
                     {
                        left: percent(clip.start, duration),
                        width: percent(clip.end - clip.start, duration),
                        "--clip-color": clipColor(clip.color),
                     } as CSSProperties
                  }
               />
            ))}
         </div>
      ),
      [clips, duration]
   );
   const move = (bar: HTMLElement, clientX: number, grab: number) => {
      const { left, width } = bar.getBoundingClientRect();
      hold.current = { pointer: (clientX - left) / width, grab, minimum: minimumFrameWidth / width };
      onMove();
   };
   return (
      <div
         className="timeline-overview"
         data-shown={shown}
         aria-hidden="true"
         style={
            {
               "--minimum": `${minimumFrameWidth}px`,
               "--share": length / duration,
               "--progress": shown ? start / (duration - length) : 0,
            } as CSSProperties
         }
         onPointerDown={(event) => {
            if (event.button !== 0) return;
            event.preventDefault();
            const { left, right, width } = frame.current!.getBoundingClientRect();
            event.currentTarget.setPointerCapture(event.pointerId);
            move(event.currentTarget, event.clientX, event.clientX >= left && event.clientX <= right ? (event.clientX - left) / width : 0.5);
         }}
         onPointerMove={(event) => {
            if (hold.current) move(event.currentTarget, event.clientX, hold.current.grab);
         }}
         onLostPointerCapture={() => {
            hold.current = null;
         }}
      >
         {track}
         <span className="overview-window" ref={frame} />
         {shown && <OverviewPlayhead clock={clock} frames={frames} duration={duration} />}
      </div>
   );
}
