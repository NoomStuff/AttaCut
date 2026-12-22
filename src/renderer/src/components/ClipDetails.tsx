import { useState } from "react";
import type { CSSProperties, ReactNode } from "react";

/** Room for the longest time the video can show. Punctuation is about half a digit wide. */
function timeWidth(longest: string): string {
   return `${[...longest].reduce((width, character) => width + (/\d/.test(character) ? 1 : 0.5), 0)}ch`;
}

/** What sits at the playhead: a clip, or the gap between two. Every part keeps its place and width when that changes. */
export function ClipDetails({
   subject,
   clip,
   total,
   longest,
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
   start: ReactNode;
   end: ReactNode;
   length: string;
}) {
   const [first] = useState(subject);
   const [changed, setChanged] = useState(false);
   if (!changed && subject !== first) setChanged(true);
   const digits = "0".repeat(String(total).length);
   return (
      <div
         className="clip-details"
         data-gap={clip ? undefined : ""}
         data-changed={changed || undefined}
         style={{ "--time-width": timeWidth(longest) } as CSSProperties}
      >
         <i style={{ backgroundColor: clip?.color }} />
         <span className="clip-name" data-widest={`Clip ${digits} of ${digits}`}>
            {clip ? (
               <span key="clip">
                  Clip <span key={`clip-${clip.number}`}>{clip.number}</span>
                  <small key={`total-${total}`}> of {total}</small>
               </span>
            ) : (
               <span key="gap">Not kept</span>
            )}
         </span>
         <div className="clip-boundaries">
            <label className="time-field">
               <span>Start</span>
               {start}
            </label>
            <label className="time-field">
               <span>End</span>
               {end}
            </label>
            <span className="clip-duration">
               <small>Duration</small>
               <time key={subject}>{length}</time>
            </span>
         </div>
      </div>
   );
}
