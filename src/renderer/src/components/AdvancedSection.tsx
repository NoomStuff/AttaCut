import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { faChevronDown } from "@fortawesome/free-solid-svg-icons";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";

/** Keep in step with `--advanced-duration` in ExportPanel.css. */
const advancedDuration = 280;

/**
 * The options are always rendered and visible inside a box whose height animates between
 * 0 and its content's real height, so unfolding uncovers them instead of fading them in.
 * The box clips only while it moves: once open, a dropdown inside can spill past it.
 */
export function AdvancedSection({ open, summary, onToggle, children }: { open: boolean; summary: string; onToggle: () => void; children: ReactNode }) {
   const section = useRef<HTMLDivElement>(null);
   const [settled, setSettled] = useState(true);
   const settle = useRef<number | undefined>(undefined);
   useEffect(() => () => window.clearTimeout(settle.current), []);
   return (
      <div className="card export-advanced" ref={section} data-open={open} data-settled={settled}>
         <button
            type="button"
            className="export-advanced-toggle"
            aria-expanded={open}
            aria-controls="export-advanced-options"
            onClick={() => {
               window.clearTimeout(settle.current);
               setSettled(false);
               settle.current = window.setTimeout(() => setSettled(true), advancedDuration + 40);
               if (!open && section.current) keepGrowingSectionInView(section.current);
               onToggle();
            }}
         >
            <span>Advanced</span>
            {/* Hidden options still change the output, so the closed header names the ones that are on. */}
            {summary && (
               <span className="export-advanced-summary" aria-hidden={open || undefined}>
                  {summary}
               </span>
            )}
            <FontAwesomeIcon className="export-advanced-chevron" icon={faChevronDown} />
         </button>
         {/* Folded options stay out of the tab order once the fold finishes; while it moves they stay live. */}
         <div className="export-advanced-content" id="export-advanced-options" inert={!open && settled}>
            <div className="export-advanced-body">{children}</div>
         </div>
      </div>
   );
}

/** The Advanced section sits at the bottom of the scrolling body, so opening it would grow
    the new options below the fold. This follows the growth frame by frame until it settles,
    without ever pushing the section's header above the top. */
function keepGrowingSectionInView(section: HTMLElement) {
   const scroller = section.closest<HTMLElement>(".modal-body");
   if (!scroller) return;
   const margin = 12;
   const start = performance.now();
   const step = () => {
      const area = scroller.getBoundingClientRect();
      const box = section.getBoundingClientRect();
      const shift = Math.min(box.bottom - (area.bottom - margin), box.top - (area.top + margin));
      if (shift > 0) scroller.scrollTop += shift;
      if (performance.now() - start < advancedDuration + 80) requestAnimationFrame(step);
   };
   requestAnimationFrame(step);
}
