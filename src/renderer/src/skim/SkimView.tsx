import { useEffect, useEffectEvent, useLayoutEffect, useRef } from "react";
import type { RefObject } from "react";
import { formatTime } from "../../../shared/time";
import type { Skimmer } from "./skimmer";
import "./skim.css";

/** Crossing the timeline on the way to a button takes less than this. */
const enterMs = 50;
/** A click stops on the frame under the pointer, so it takes this many px of movement to start skimming again. */
const resumePx = 3;
/** Wait for zooming and panning to stop before preparing pictures for the new view. */
const viewSettleMs = 120;
const easeOut = "cubic-bezier(0.2, 0.8, 0.2, 1)";
const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export function SkimLine({
   viewport,
   skimmer,
   start,
   length,
   width,
   disabled,
   timeAt,
   playhead,
}: {
   viewport: RefObject<HTMLDivElement | null>;
   skimmer: Skimmer;
   start: number;
   length: number;
   width: number;
   disabled: boolean;
   /** The time a click at this position goes to. */
   timeAt: (clientX: number) => number;
   playhead: () => number;
}) {
   const line = useRef<HTMLDivElement>(null);
   const label = useRef<HTMLTimeElement>(null);
   const pointer = useRef({ x: 0, active: false });
   const offset = (time: number) => ((time - start) / length) * width;
   const place = useEffectEvent(() => {
      const time = timeAt(pointer.current.x);
      const x = offset(time);
      const chip = label.current!;
      chip.textContent = formatTime(time);
      line.current!.style.transform = `translateX(${x}px)`;
      const half = chip.offsetWidth / 2;
      chip.style.setProperty("--nudge", `${Math.max(0, half - x) - Math.max(0, x + half - width)}px`);
      skimmer.show(time);
   });
   const enter = useEffectEvent((timeline: HTMLElement) => {
      const element = line.current;
      if (!element) return;
      pointer.current.active = true;
      for (const animation of element.getAnimations({ subtree: true })) animation.cancel();
      timeline.dataset["skimming"] = "";
      element.classList.add("active");
      place();
      if (reducedMotion()) return;
      element.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 90, easing: "ease-out" });
      element.querySelector("i")!.animate([{ transform: "scaleY(0.3)" }, { transform: "scaleY(1)" }], { duration: 160, easing: easeOut });
   });
   /** On leaving, the line slides home to the playhead while the preview fades back to it. A click leaves the line where the playhead lands. */
   const leave = useEffectEvent((timeline: HTMLElement, clicked: boolean) => {
      if (!pointer.current.active) return;
      pointer.current.active = false;
      delete timeline.dataset["skimming"];
      if (clicked) skimmer.handOver();
      else skimmer.hide();
      const element = line.current;
      // Closing the video removes the line before this runs.
      if (!element) return;
      const from = element.style.transform;
      const home = offset(playhead());
      element.classList.remove("active");
      if (reducedMotion()) return;
      const slides = !clicked && home >= 0 && home <= width;
      element.animate(
         [
            { visibility: "visible", transform: from, opacity: 1 },
            { visibility: "visible", transform: slides ? `translateX(${home}px)` : from, opacity: 0 },
         ],
         { duration: clicked ? 110 : 200, easing: easeOut }
      );
      label.current!.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 80, fill: "backwards" });
   });
   useEffect(() => {
      if (disabled) return;
      const element = viewport.current!;
      let timer = 0;
      let pressedAt: number | null = null;
      const move = (event: PointerEvent) => {
         if (event.pointerType === "touch" || event.buttons) return;
         pointer.current.x = event.clientX;
         if (pressedAt !== null && Math.abs(event.clientX - pressedAt) < resumePx) return;
         if (pointer.current.active) place();
         else if (pressedAt !== null) enter(element);
         else timer ||= window.setTimeout(() => enter(element), enterMs);
         pressedAt = null;
      };
      const stop = (clicked: boolean) => {
         window.clearTimeout(timer);
         timer = 0;
         leave(element, clicked);
      };
      const press = (event: PointerEvent) => {
         pressedAt = event.clientX;
         stop(event.button !== 1);
      };
      const exit = () => {
         pressedAt = null;
         stop(false);
      };
      element.addEventListener("pointermove", move);
      element.addEventListener("pointerdown", press);
      element.addEventListener("pointerleave", exit);
      return () => {
         stop(false);
         element.removeEventListener("pointermove", move);
         element.removeEventListener("pointerdown", press);
         element.removeEventListener("pointerleave", exit);
      };
   }, [viewport, skimmer, disabled]);
   // Zooming and panning move the timeline under a pointer that stays still.
   useLayoutEffect(() => {
      if (pointer.current.active) place();
   }, [start, length, width, timeAt]);
   useEffect(() => {
      const timer = window.setTimeout(() => skimmer.prepare({ start, end: start + length, width }), viewSettleMs);
      return () => window.clearTimeout(timer);
   }, [skimmer, start, length, width]);
   return (
      <div ref={line} className="skim-line" aria-hidden="true">
         <i />
         <time ref={label} />
      </div>
   );
}

/** Mounts the skimmer's canvas over the video. */
export function SkimFrame({ skimmer }: { skimmer: Skimmer }) {
   const host = useRef<HTMLDivElement>(null);
   useLayoutEffect(() => {
      host.current!.append(skimmer.canvas);
      return () => skimmer.canvas.remove();
   }, [skimmer]);
   return <div ref={host} className="player-surface-host" />;
}
