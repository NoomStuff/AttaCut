import { useEffect, useLayoutEffect, useState } from "react";
import type { RefObject } from "react";

/**
 * The loading stand-in and the player run the same motion from the same start time, so a swap between them mid-step lands on the same position.
 */
export interface StageStep {
   id: number;
   direction: -1 | 1;
   started: number;
   frame: HTMLCanvasElement | null;
   /** When the dock began to show the new video. A slow open shows the loading dock first. */
   dockShown: number | null;
}

const easing = "cubic-bezier(.22,.8,.3,1)";
const stepPushMs = 320;
const dockFadeMs = 260;

const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

function play(node: Element | null, keyframes: Keyframe[], duration: number, step: StageStep): Animation | null {
   const elapsed = performance.now() - step.started;
   if (!node || elapsed >= duration) return null;
   const animation = node.animate(keyframes, { duration, easing, fill: "backwards" });
   animation.currentTime = Math.max(0, elapsed);
   return animation;
}

/** Copies a picture, or the part of it that `area` gives in fractions of its size. */
export function captureFrame(
   element: HTMLImageElement | HTMLCanvasElement | null,
   area = { x: 0, y: 0, width: 1, height: 1 },
   limit = { width: 1920, height: 1080 }
): HTMLCanvasElement | null {
   if (!element) return null;
   const [width, height] =
      element instanceof HTMLImageElement ? (element.complete ? [element.naturalWidth, element.naturalHeight] : [0, 0]) : [element.width, element.height];
   if (!width || !height) return null;
   const from = { x: area.x * width, y: area.y * height, width: area.width * width, height: area.height * height };
   const scale = Math.min(1, limit.width / from.width, limit.height / from.height);
   const canvas = document.createElement("canvas");
   canvas.width = Math.round(from.width * scale);
   canvas.height = Math.round(from.height * scale);
   try {
      canvas.getContext("2d")?.drawImage(element, from.x, from.y, from.width, from.height, 0, 0, canvas.width, canvas.height);
      return canvas;
   } catch {
      return null;
   }
}

/** True until a step's pictures have passed and its dock has faded in, which can take longer than opening the video. */
export function useStepRunning(step: StageStep | null): boolean {
   const [finished, setFinished] = useState<StageStep | null>(null);
   useEffect(() => {
      if (!step) return;
      let timer = 0;
      const wait = () => {
         const end = Math.max(step.started + stepPushMs, (step.dockShown ?? 0) + dockFadeMs) + 40;
         const left = end - performance.now();
         if (left > 0) timer = window.setTimeout(wait, left);
         else setFinished(step);
      };
      wait();
      return () => window.clearTimeout(timer);
   }, [step]);
   return !!step && finished !== step && !reducedMotion();
}

/** Runs once two frames in a row are on time. Mounting a video holds up frames, and motion started then would jump. */
function onSteadyFrames(run: () => void): () => void {
   const begun = performance.now();
   let previous = begun;
   let steady = 0;
   let frame = requestAnimationFrame(function check() {
      const now = performance.now();
      steady = now - previous < 34 ? steady + 1 : 0;
      previous = now;
      if (steady >= 2 || now - begun > 200) run();
      else frame = requestAnimationFrame(check);
   });
   return () => cancelAnimationFrame(frame);
}

/** The dock fades in from the side the video comes from, once, when it is ready to show the new video. */
export function useDockFade(step: StageStep | null, node: RefObject<HTMLElement | null>, ready: boolean): void {
   useLayoutEffect(() => {
      const dock = node.current;
      if (!step || !dock || !ready || reducedMotion()) return;
      const elapsed = step.dockShown === null ? 0 : performance.now() - step.dockShown;
      if (elapsed >= dockFadeMs) return;
      const animation = dock.animate(
         [
            { opacity: 0.3, transform: `translateX(${step.direction}rem)` },
            { opacity: 1, transform: "none" },
         ],
         {
            duration: dockFadeMs,
            easing,
            fill: "backwards",
         }
      );
      animation.currentTime = elapsed;
      let cancel = () => {};
      if (step.dockShown === null) {
         animation.pause();
         cancel = onSteadyFrames(() => {
            step.dockShown = performance.now();
            animation.play();
         });
      }
      return () => {
         cancel();
         animation.cancel();
      };
   }, [step, node, ready]);
}

export function useStagePush(step: StageStep | null, frame: RefObject<HTMLElement | null>, outgoing: RefObject<HTMLCanvasElement | null>): void {
   useLayoutEffect(() => {
      const canvas = outgoing.current;
      if (!step || reducedMotion()) {
         if (canvas) canvas.hidden = true;
         return;
      }
      if (canvas) {
         canvas.hidden = !step.frame;
         if (step.frame) {
            canvas.width = step.frame.width;
            canvas.height = step.frame.height;
            canvas.getContext("2d")?.drawImage(step.frame, 0, 0);
         }
      }
      const animations = [
         play(frame.current, [{ transform: `translateX(${step.direction * 100}%)` }, { transform: "none" }], stepPushMs, step),
         step.frame && canvas ? play(canvas, [{ transform: "none" }, { transform: `translateX(${-step.direction * 100}%)` }], stepPushMs, step) : null,
      ];
      const last = animations.find(Boolean);
      const hide = () => {
         if (canvas) canvas.hidden = true;
      };
      if (last) void last.finished.then(hide, () => undefined);
      else hide();
      return () => {
         for (const animation of animations) animation?.cancel();
      };
   }, [step, frame, outgoing]);
}
