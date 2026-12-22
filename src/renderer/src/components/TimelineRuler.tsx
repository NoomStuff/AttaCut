import { memo, useMemo } from "react";
import type { CSSProperties } from "react";
import { clamp, formatTime } from "../../../shared/time";
import { visibleKeyframes } from "../editor/timelineView";

// Fixed ruler steps keep a tick's time the same while zooming and panning.
const rulerSteps = Array.from({ length: 25 }, (_, index) => 0.125 * 2 ** index);

/** Keyframe ticks appear in a wave from the playhead at this many px per second, capped at the given spread. */
const keyframeWaveSpeed = 3200;
export const keyframeWaveMs = 380;

interface RulerView {
   start: number;
   length: number;
   pxPerSecond: number;
}

/** Multiples of `step` inside the view. */
function ticksInView({ start, length }: RulerView, step: number): number[] {
   const ticks: number[] = [];
   for (let point = Math.ceil((start - 0.0001) / step) * step; point <= start + length; point += step) ticks.push(+point.toFixed(6));
   return ticks;
}

export const TimelineRuler = memo(function TimelineRuler({
   chipWidth,
   fadeStart,
   fadeEnd,
   ...view
}: RulerView & { chipWidth: number; fadeStart: boolean; fadeEnd: boolean }) {
   const { start, length, pxPerSecond } = view;
   const majorStep = rulerSteps.find((step) => step * pxPerSecond >= 100) ?? rulerSteps.at(-1)!;
   const minorStep = majorStep / 2;
   const minorSpacing = minorStep * pxPerSecond;
   const minorOpacity = clamp((minorSpacing - 50) / 50, 0, 1);
   // Minor-tick labels fade in before the tick turns major, so the switch does not pop.
   const minorLabelOpacity = clamp((minorSpacing - 70) / 30, 0, 1);
   // Labels fade near the centered time chip instead of vanishing, so panning never pops them.
   const labelFade = (point: number) => (chipWidth > 0 ? clamp((Math.abs(point - (start + length / 2)) * pxPerSecond - chipWidth / 2) / 14, 0, 1) : 1);
   const tick = (point: number, kind: "major" | "minor") => {
      const percent = ((point - start) / length) * 100;
      const align = !fadeStart && percent < 2 ? " edge-start" : !fadeEnd && percent > 98 ? " edge-end" : "";
      const labelOpacity = kind === "major" ? 1 : minorLabelOpacity;
      return (
         <span
            key={point}
            className={`ruler-tick ${kind}${align}`}
            style={{ left: `${Math.round((point - start) * pxPerSecond)}px`, ...(kind === "minor" && { opacity: minorOpacity }) }}
         >
            {labelOpacity > 0 && (
               <em style={{ opacity: labelFade(point) * labelOpacity }}>{formatTime(point, (kind === "major" ? majorStep : minorStep) < 1 ? 2 : 0)}</em>
            )}
         </span>
      );
   };
   return (
      <div className="timeline-ruler" aria-hidden="true">
         {pxPerSecond > 0 && ticksInView(view, majorStep).map((point) => tick(point, "major"))}
         {minorOpacity > 0 &&
            ticksInView(view, minorStep)
               .filter((point) => Math.abs(point / majorStep - Math.round(point / majorStep)) > 0.001)
               .map((point) => tick(point, "minor"))}
      </div>
   );
});

export const KeyframeRuler = memo(function KeyframeRuler({
   keyframes,
   start,
   length,
   pxPerSecond,
   frameStep,
   duration,
   arriveFrom,
   leaveFrom,
}: RulerView & { keyframes: number[]; frameStep: number; duration: number; arriveFrom: number | null; leaveFrom: number | null }) {
   const { ticks, opacity } = useMemo(() => visibleKeyframes(keyframes, start, length, pxPerSecond), [keyframes, start, length, pxPerSecond]);
   // The first and last frames are always keyframes in practice, so marking them says nothing.
   const edge = Math.max(frameStep, 0.0001);
   // Both waves start at the playhead, so ticks leave in the order they arrived.
   const origin = leaveFrom ?? arriveFrom;
   return (
      <div className="keyframe-ruler" aria-hidden="true">
         {ticks
            .filter((point) => point >= edge / 2 && point <= duration - edge * 1.5)
            .map((point) => {
               const delay =
                  origin === null || pxPerSecond <= 0
                     ? 0
                     : Math.round(Math.min((Math.abs(point - origin) * pxPerSecond * 1000) / keyframeWaveSpeed, keyframeWaveMs));
               return (
                  <i
                     key={point}
                     className={`keyframe-tick${arriveFrom !== null ? " pop" : ""}${leaveFrom !== null ? " leaving" : ""}`}
                     style={
                        {
                           left: `${Math.round((point - start) * pxPerSecond)}px`,
                           opacity,
                           "--kf-o": opacity,
                           ...(origin !== null && { "--pop-delay": `${delay}ms` }),
                        } as CSSProperties
                     }
                  />
               );
            })}
      </div>
   );
});
