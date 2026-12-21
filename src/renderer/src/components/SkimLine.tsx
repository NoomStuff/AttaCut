import { useEffect, useSyncExternalStore } from "react";
import type { RefObject } from "react";
import { formatTime } from "../../../shared/time";
import type { Skimmer } from "../lib/skimmer";
import "./Skim.css";

/** Crossing the timeline on the way to a button shouldn't change the picture. */
const restMs = 90;
/** Times land this many px apart, so a slow hover doesn't ask for every frame it crosses. */
const spacing = 3;
/** After a click the video shows its own full-size frame, so the pointer has to move this many px before skimming covers it. */
const leavePx = 8;

export function SkimLine({
   viewport,
   skimmer,
   start,
   length,
   duration,
   disabled,
}: {
   viewport: RefObject<HTMLDivElement | null>;
   skimmer: Skimmer;
   start: number;
   length: number;
   duration: number;
   disabled: boolean;
}) {
   const time = useSyncExternalStore(skimmer.subscribe, skimmer.get);
   useEffect(() => {
      if (disabled) return;
      const element = viewport.current!;
      let rest = 0;
      let pressedAt: number | null = null;
      const stop = () => {
         window.clearTimeout(rest);
         rest = 0;
         skimmer.set(null);
      };
      const press = (event: PointerEvent) => {
         pressedAt = event.clientX;
         stop();
      };
      const move = (event: PointerEvent) => {
         if (event.buttons) return press(event);
         if (pressedAt !== null && Math.abs(event.clientX - pressedAt) < leavePx) return;
         pressedAt = null;
         const rect = element.getBoundingClientRect();
         const step = (spacing * length) / rect.width;
         const at = start + ((event.clientX - rect.left) / rect.width) * length;
         const next = Math.min(Math.max(0, Math.round(at / step) * step), duration - 0.05);
         if (skimmer.get() !== null) return skimmer.set(next);
         window.clearTimeout(rest);
         rest = window.setTimeout(() => skimmer.set(next), restMs);
      };
      element.addEventListener("pointermove", move);
      element.addEventListener("pointerdown", press);
      element.addEventListener("pointerleave", stop);
      return () => {
         stop();
         element.removeEventListener("pointermove", move);
         element.removeEventListener("pointerdown", press);
         element.removeEventListener("pointerleave", stop);
      };
   }, [viewport, skimmer, start, length, duration, disabled]);
   if (time === null || time < start || time > start + length) return null;
   return <span className="skim-line" aria-hidden="true" style={{ left: `${((time - start) / length) * 100}%` }} />;
}

/** Covers the paused video while skimming. The playhead and the video under it stay where they were. */
export function SkimFrame({ skimmer }: { skimmer: Skimmer }) {
   const time = useSyncExternalStore(skimmer.subscribe, skimmer.get);
   const image = useSyncExternalStore(skimmer.stills.subscribe, () => (time === null ? null : (skimmer.stills.exact(time) ?? skimmer.stills.nearest(time))));
   if (time === null || !image) return null;
   return (
      <>
         <img className="stage-poster" src={image} alt="" aria-hidden="true" />
         <span className="player-pill skim-time" aria-hidden="true">
            {formatTime(time)}
         </span>
      </>
   );
}
