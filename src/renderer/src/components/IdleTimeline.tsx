import { useEffect, useState, type CSSProperties } from "react";
import type { Clip } from "../../../shared/types";
import { clipChanges } from "../editor/clipChanges";
import { clipColor } from "../editor/colors";

const width = 560;
const clip = (id: string, start: number, end: number, color: number): Clip => ({ id, start, end, color });
const kept = clip("a", 0, 184, 0);
const middle = clip("c", 224, 336, 2);

interface Step {
   clips: Clip[];
   /** Where the playhead is heading, or null while it is out of sight. */
   playhead: number | null;
   /** How long the playhead takes to get there. */
   travel?: number;
   /** The handle under the pointer, at the start of the last clip. */
   handle?: "nearby" | "dragging";
   lasts: number;
}
/** One pass over a recording: cut out a piece, split what is left, trim the rest. */
const steps: Step[] = [
   { clips: [clip("a", 0, width, 0)], playhead: null, lasts: 900 },
   { clips: [clip("a", 0, width, 0)], playhead: 184, travel: 900, lasts: 900 },
   { clips: [kept, clip("b", 184, width, 1)], playhead: 224, travel: 260, lasts: 260 },
   { clips: [kept, clip("b", 184, 224, 1), clip("c", 224, width, 2)], playhead: 336, travel: 600, lasts: 350 },
   { clips: [kept, clip("c", 224, width, 2)], playhead: 336, travel: 600, lasts: 250 },
   { clips: [kept, middle, clip("d", 336, width, 1)], playhead: 336, lasts: 500 },
   { clips: [kept, middle, clip("d", 336, width, 1)], playhead: 336, handle: "nearby", lasts: 300 },
   { clips: [kept, middle, clip("d", 389, width, 1)], playhead: 389, travel: 600, handle: "dragging", lasts: 700 },
   { clips: [kept, middle, clip("d", 389, width, 1)], playhead: width, travel: 850, lasts: 750 },
   { clips: [kept, middle, clip("d", 389, width, 1)], playhead: null, lasts: Infinity },
];
const finished = steps.length - 1;

/** The start screen's decoration. It wears the timeline's own styles, so clips and handles keep matching the editor. */
export function IdleTimeline() {
   const [index, setIndex] = useState(() => (window.matchMedia("(prefers-reduced-motion: reduce)").matches ? finished : 0));
   const { clips, playhead, travel, handle, lasts } = steps[index]!;
   useEffect(() => {
      if (index === finished) return;
      const timer = setTimeout(() => setIndex(index + 1), lasts);
      return () => clearTimeout(timer);
   }, [index, lasts]);
   const { exiting, flashes } = clipChanges(steps[index - 1]?.clips ?? clips, clips);
   const selected = playhead === null ? undefined : clips.findLast((clip) => clip.start <= playhead);
   const shown = [...clips.map((clip) => ({ clip, leaving: false })), ...exiting.map(({ clip }) => ({ clip, leaving: true }))];
   return (
      <div className="idle-timeline" aria-hidden="true" style={{ "--travel": `${travel ?? 0}ms` } as CSSProperties}>
         <div className="timeline-track">
            <div className="excluded-track" />
            {shown.map(({ clip, leaving }) => (
               <div
                  key={clip.id}
                  data-lifted={handle === "dragging" && clip === clips.at(-1)}
                  className={`clip-range${clip === selected ? " selected" : ""}${leaving ? " leaving" : flashes.has(clip.id) ? " flash" : ""}`}
                  style={{ left: clip.start, width: clip.end - clip.start, "--clip-color": clipColor(clip.color) } as CSSProperties}
               >
                  <span className="clip-sides" />
                  {(["start", "end"] as const).map((side) => (
                     <span
                        key={side}
                        className={`trim-handle ${side}${flashes.get(clip.id)?.includes(side) ? " split-edge" : ""}${handle && side === "start" && clip === clips.at(-1) ? ` ${handle}` : ""}`}
                     >
                        <span />
                     </span>
                  ))}
               </div>
            ))}
         </div>
         <div
            className="playhead"
            data-trimming={handle === "dragging"}
            style={{ left: playhead ?? (index ? width : 0), opacity: playhead === null ? 0 : undefined }}
         >
            <span />
            <i />
         </div>
      </div>
   );
}
