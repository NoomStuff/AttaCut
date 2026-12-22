import { useLayoutEffect } from "react";
import type { RefObject } from "react";

/**
 * The loading stand-in and the player run the same motion from the same start time, so a swap between them mid-step lands on the same position.
 */
export interface StageStep {
   id: number;
   direction: -1 | 1;
   started: number;
   frame: HTMLCanvasElement | null;
   timeline: HTMLElement | null;
}

const easing = "cubic-bezier(.22,.8,.3,1)";
export const stepPushMs = 320;

const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

function play(node: Element | null, keyframes: Keyframe[], duration: number, step: StageStep): Animation | null {
   const elapsed = performance.now() - step.started;
   if (!node || elapsed >= duration) return null;
   const animation = node.animate(keyframes, { duration, easing, fill: "backwards" });
   animation.currentTime = Math.max(0, elapsed);
   return animation;
}

export function captureFrame(element: HTMLImageElement | HTMLCanvasElement | null): HTMLCanvasElement | null {
   if (!element) return null;
   const [width, height] =
      element instanceof HTMLImageElement ? (element.complete ? [element.naturalWidth, element.naturalHeight] : [0, 0]) : [element.width, element.height];
   if (!width || !height) return null;
   const scale = Math.min(1, 1920 / width, 1080 / height);
   const canvas = document.createElement("canvas");
   canvas.width = Math.round(width * scale);
   canvas.height = Math.round(height * scale);
   try {
      canvas.getContext("2d")?.drawImage(element, 0, 0, canvas.width, canvas.height);
      return canvas;
   } catch {
      return null;
   }
}

/** A still copy of a timeline. Cloning a canvas drops its pixels, so those are copied over. */
export function captureTimeline(section: HTMLElement | null): HTMLElement | null {
   if (!section) return null;
   const copy = section.cloneNode(true) as HTMLElement;
   const canvases = copy.querySelectorAll("canvas");
   section.querySelectorAll("canvas").forEach((canvas, index) => {
      if (canvas.width && canvas.height) canvases[index]?.getContext("2d")?.drawImage(canvas, 0, 0);
   });
   for (const node of [copy, ...copy.querySelectorAll("*")]) {
      for (const name of ["id", "role", "aria-label", "data-command", "data-clip-id"]) node.removeAttribute(name);
   }
   copy.classList.add("leaving-timeline");
   copy.setAttribute("aria-hidden", "true");
   copy.inert = true;
   return copy;
}

/** The timelines pass through the dock in step with the video, while the dock itself stays put. */
export function useTimelinePush(step: StageStep | null, section: RefObject<HTMLElement | null>): void {
   useLayoutEffect(() => {
      const arriving = section.current;
      const dock = arriving?.parentElement;
      if (!step || !dock || reducedMotion()) return;
      const outside = (side: number) => ({ transform: `translateX(calc(${side} * (100% + 2rem)))` });
      const entrance = play(arriving, [outside(step.direction), { transform: "none" }], stepPushMs, step);
      if (!entrance) return;
      // The loader and the editor overlap for a moment, so each shows its own copy.
      const leaving = captureTimeline(step.timeline);
      if (leaving) {
         leaving.style.width = `${arriving.offsetWidth}px`;
         dock.append(leaving);
         play(leaving, [{ transform: "none" }, outside(-step.direction)], stepPushMs, step);
      }
      dock.dataset["stepping"] = "";
      const settle = () => {
         leaving?.remove();
         delete dock.dataset["stepping"];
      };
      entrance.finished.then(settle, () => undefined);
      return () => {
         entrance.cancel();
         settle();
      };
   }, [step, section]);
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
