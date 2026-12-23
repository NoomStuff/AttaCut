import { useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { formatTime } from "../../../shared/time";

/** Room for the longest time the video can show. Punctuation is about half a digit wide. */
function timeWidth(longest: string): string {
   return `${[...longest].reduce((width, character) => width + (/\d/.test(character) ? 1 : 0.5), 0)}ch`;
}

interface Shown {
   subject: string;
   number: number | null;
   total: number;
   start: number;
   end: number;
}

function Crossfade({ id, gap, previous, children }: { id: number; gap: boolean; previous?: { gap: boolean; value: ReactNode } | null; children: ReactNode }) {
   return (
      <span className="crossfade">
         {previous && (
            <span key={`previous-${id}`} className="previous" data-gap={previous.gap ? "" : undefined} aria-hidden="true">
               {previous.value}
            </span>
         )}
         <span key={id} data-gap={gap ? "" : undefined}>
            {children}
         </span>
      </span>
   );
}

function clipName({ number, total }: Shown) {
   return number === null ? (
      "Not kept"
   ) : (
      <>
         Clip {number}
         <small> of {total}</small>
      </>
   );
}

/** What sits at the playhead: a clip, or the gap between two. Every part keeps its place and width when that changes. */
export function ClipDetails({
   subject,
   clip,
   total,
   longest,
   range,
   start,
   end,
   length,
}: {
   /** Changes when another clip or gap is shown, which fades the new values in. */
   subject: string;
   /** Null for a gap. */
   clip: { number: number; color: string } | null;
   total: number;
   /** The video's length as shown, which no other time here outgrows. */
   longest: string;
   range: { start: number; end: number };
   start: ReactNode;
   end: ReactNode;
   length: string;
}) {
   const now: Shown = { subject, number: clip?.number ?? null, total, start: range.start, end: range.end };
   const [{ shown, previous, id }, setState] = useState<{ shown: Shown; previous: Shown | null; id: number }>({ shown: now, previous: null, id: 0 });
   if ((Object.keys(now) as (keyof Shown)[]).some((key) => now[key] !== shown[key])) {
      // Dragging a handle changes the times of the same clip, and those follow the pointer without a fade.
      const fades = now.subject !== shown.subject || now.number !== shown.number || now.total !== shown.total;
      // A change during a fade lets it run on, so scrubbing over many clips doesn't keep starting it again.
      setState({ shown: now, previous: fades ? (previous ?? shown) : null, id: fades && !previous ? id + 1 : id });
   }
   const fade = (read: (values: Shown) => ReactNode) => ({
      id,
      gap: !clip,
      previous: previous && { gap: previous.number === null, value: read(previous) },
   });
   const time = (value: number) => <time>{formatTime(value)}</time>;
   const digits = "0".repeat(String(total).length);
   return (
      <div
         className="clip-details"
         data-gap={clip ? undefined : ""}
         style={{ "--time-width": timeWidth(longest) } as CSSProperties}
         onAnimationEnd={(event) => {
            if (event.animationName === "value-in") setState((current) => ({ ...current, previous: null }));
         }}
      >
         <i style={{ backgroundColor: clip?.color }} />
         <span className="clip-name" data-widest={`Clip ${digits} of ${digits}`}>
            <Crossfade {...fade(clipName)}>{clipName(now)}</Crossfade>
         </span>
         <div className="clip-boundaries">
            <label className="time-field">
               <span>Start</span>
               <Crossfade {...fade(({ start }) => time(start))}>{start}</Crossfade>
            </label>
            <label className="time-field">
               <span>End</span>
               <Crossfade {...fade(({ end }) => time(end))}>{end}</Crossfade>
            </label>
            <span className="clip-duration">
               <small>Duration</small>
               <Crossfade {...fade(({ start, end }) => time(end - start))}>
                  <time>{length}</time>
               </Crossfade>
            </span>
         </div>
      </div>
   );
}
