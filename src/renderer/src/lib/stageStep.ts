import { useLayoutEffect } from "react";
import type { RefObject } from "react";

/**
 * A step to the previous or next video in the folder. The stage pushes the frame that was
 * showing out one side while the new video comes in from the other, like a carousel. The
 * loading stand-in and the player each run the same motion from its start time, so the swap
 * between them mid-step lands on the same position.
 */
export interface StageStep {
   id: number;
   direction: -1 | 1;
   started: number;
   /** The picture that was showing, or null when nothing had loaded yet. */
   frame: HTMLCanvasElement | null;
}

const easing = "cubic-bezier(.22,.8,.3,1)";
export const stepPushMs = 320;
const nudgeMs = 280;

const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

function play(node: Element | null, keyframes: Keyframe[], duration: number, step: StageStep): Animation | null {
   const elapsed = performance.now() - step.started;
   if (!node || elapsed >= duration) return null;
   const animation = node.animate(keyframes, { duration, easing, fill: "backwards" });
   animation.currentTime = Math.max(0, elapsed);
   return animation;
}

/** Copies the picture an element shows, letterboxing excluded, at up to 1920x1080. */
export function captureFrame(element: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement | null): HTMLCanvasElement | null {
   if (!element) return null;
   const [width, height] =
      element instanceof HTMLVideoElement
         ? element.readyState >= 2
            ? [element.videoWidth, element.videoHeight]
            : [0, 0]
         : element instanceof HTMLImageElement
           ? element.complete
              ? [element.naturalWidth, element.naturalHeight]
              : [0, 0]
           : [element.width, element.height];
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

/** Pushes the outgoing picture out and the stage's frame in, for as much of the step as is left. */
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

/** The editor's details for the new video nudge in from the side it came from. */
export function useStageNudge(step: StageStep | null, node: RefObject<HTMLElement | null>): void {
   useLayoutEffect(() => {
      if (!step || reducedMotion()) return;
      const animation = play(
         node.current,
         [
            { opacity: 0, transform: `translateX(${step.direction * 16}px)` },
            { opacity: 1, transform: "none" },
         ],
         nudgeMs,
         step
      );
      return () => animation?.cancel();
   }, [step, node]);
}
