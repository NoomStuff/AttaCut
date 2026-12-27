import { useEffect, useEffectEvent, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import type { RefObject } from "react";
import { formatTime } from "../../../shared/time";
import { useExitValue } from "../lib/motion";
import type { Skimmer } from "./skimmer";
import "./skim.css";

const enterMs = 50;
/** A click stops on the frame under the pointer, so it takes this many px of movement to start skimming again. */
const resumePx = 3;
/** Wait for zooming and panning to stop before preparing pictures for the new view. */
const viewSettleMs = 120;

export function SkimLine({
   viewport,
   skimmer,
   start,
   length,
   width,
   disabled,
   targetAt,
}: {
   viewport: RefObject<HTMLDivElement | null>;
   skimmer: Skimmer;
   start: number;
   length: number;
   width: number;
   disabled: boolean;
   /** The time a click at this position goes to, and the frame it shows. */
   targetAt: (clientX: number) => { time: number; frame: number };
}) {
   const line = useRef<HTMLSpanElement>(null);
   const pointer = useRef({ x: 0, active: false });
   const place = useEffectEvent((fades = false) => {
      const { time, frame } = targetAt(pointer.current.x);
      const ratio = window.devicePixelRatio || 1;
      // Between two device pixels a line this thin blurs and changes brightness as it moves.
      const x = Math.round(((time - start) / length) * width * ratio) / ratio;
      line.current!.style.transform = `translateX(${x}px)`;
      skimmer.show(frame, fades);
   });
   const enter = useEffectEvent((fades: boolean) => {
      if (!line.current) return;
      pointer.current.active = true;
      line.current.classList.add("active");
      place(fades);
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
         // Right after a click the video already shows this spot, so a fade would only blur the first move.
         else if (pressedAt !== null) enter(false);
         else {
            // Crossing the timeline on the way to a button shouldn't change the picture.
            const crossing = Math.abs(event.movementY) > Math.abs(event.movementX);
            if (crossing) window.clearTimeout(timer);
            if (crossing || !timer) timer = window.setTimeout(() => enter(true), enterMs);
         }
         pressedAt = null;
      };
      const stop = (clicked: boolean) => {
         window.clearTimeout(timer);
         timer = 0;
         if (!pointer.current.active) return;
         pointer.current.active = false;
         line.current?.classList.remove("active");
         if (clicked) skimmer.handOver();
         else skimmer.hide();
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
   }, [start, length, width, targetAt]);
   useEffect(() => {
      const timer = window.setTimeout(() => skimmer.prepare({ start, end: start + length, width }), viewSettleMs);
      return () => window.clearTimeout(timer);
   }, [skimmer, start, length, width]);
   return <span ref={line} className="skim-line" aria-hidden="true" />;
}

/** Covers the paused video with the skimmer's canvas, and shows the time under the pointer. */
export function SkimFrame({ skimmer }: { skimmer: Skimmer }) {
   const host = useRef<HTMLDivElement>(null);
   const time = useSyncExternalStore(skimmer.subscribe, skimmer.time);
   const presence = useExitValue(time, 200);
   const shown = time ?? presence.value;
   useLayoutEffect(() => {
      host.current!.append(skimmer.canvas);
      return () => skimmer.canvas.remove();
   }, [skimmer]);
   return (
      <>
         <div ref={host} className="player-surface-host" />
         {shown !== null && (
            <span className={`player-pill skim-time${presence.closing && time === null ? " closing" : ""}`} aria-hidden="true">
               {formatTime(shown)}
            </span>
         )}
      </>
   );
}
