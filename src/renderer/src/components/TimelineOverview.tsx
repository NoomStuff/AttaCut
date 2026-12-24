import { useMemo, useRef } from "react";
import type { CSSProperties, RefObject } from "react";
import type { Clip } from "../../../shared/types";
import { clamp } from "../../../shared/time";
import { clipColor } from "../editor/colors";
import { useClock } from "../playback/clock";
import type { PlaybackClock } from "../playback/clock";
import "./TimelineOverview.css";

function OverviewPlayhead({ clock, duration }: { clock: PlaybackClock; duration: number }) {
   return <span className="overview-playhead" style={{ left: `${(useClock(clock) / duration) * 100}%` }} />;
}

const percentOf = (duration: number) => (time: number) => `${(time / duration) * 100}%`;

/** The whole video below a zoomed-in timeline. Dragging the frame moves the view. */
export function TimelineOverview({
   clips,
   clock,
   duration,
   start,
   length,
   held,
   onStart,
}: {
   clips: readonly Clip[];
   clock: PlaybackClock;
   duration: number;
   start: number;
   length: number;
   /** Set during a drag, so playback doesn't pull the view back to the playhead. */
   held: RefObject<boolean>;
   onStart: (start: number) => void;
}) {
   const grab = useRef<number | null>(null);
   const shown = length < duration - 0.001;
   const percent = percentOf(duration);
   // Zooming redraws the frame on every step, the clips behind it only change with an edit.
   const track = useMemo(() => {
      const place = percentOf(duration);
      return (
         <div className="overview-track">
            {clips.map((clip) => (
               <i
                  key={clip.id}
                  style={{ left: place(clip.start), width: place(clip.end - clip.start), "--clip-color": clipColor(clip.color) } as CSSProperties}
               />
            ))}
         </div>
      );
   }, [clips, duration]);
   const timeAt = (element: HTMLElement, clientX: number) => {
      const rect = element.getBoundingClientRect();
      return ((clientX - rect.left) / rect.width) * duration;
   };
   const move = (time: number) => onStart(clamp(time - grab.current!, 0, duration - length));
   return (
      <div
         className="timeline-overview"
         data-shown={shown}
         aria-hidden="true"
         onPointerDown={(event) => {
            if (event.button !== 0) return;
            event.preventDefault();
            const time = timeAt(event.currentTarget, event.clientX);
            grab.current = time >= start && time <= start + length ? time - start : length / 2;
            held.current = true;
            event.currentTarget.setPointerCapture(event.pointerId);
            move(time);
         }}
         onPointerMove={(event) => {
            if (grab.current !== null) move(timeAt(event.currentTarget, event.clientX));
         }}
         onLostPointerCapture={() => {
            grab.current = null;
            held.current = false;
         }}
      >
         {track}
         <span className="overview-window" style={{ left: percent(start), width: percent(length) }} />
         {shown && <OverviewPlayhead clock={clock} duration={duration} />}
      </div>
   );
}
