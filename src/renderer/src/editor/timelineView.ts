import { lowerBound } from "../../../shared/sorted";
import { clamp } from "../../../shared/time";

const zoomLevels = Array.from({ length: 10 }, (_, decade) => [100, 125, 150, 200, 250, 300, 400, 500, 600, 800].map((step) => step * 10 ** decade)).flat();

export function constrainViewStart(start: number, length: number, duration: number, playbackTime?: number): number {
   const end = Math.max(0, duration - length);
   if (playbackTime === undefined) return clamp(start, 0, end);
   const minimum = clamp(playbackTime - length * 0.9, 0, end);
   const maximum = clamp(playbackTime - length * 0.1, 0, end);
   return clamp(start, minimum, maximum);
}

/** A press on the overview: where the pointer is along the bar and which point of the frame it holds, both from 0 to 1. */
export interface OverviewHold {
   pointer: number;
   grab: number;
   /** The narrowest the frame is drawn, as a share of the bar. */
   minimum: number;
}

/** Where a view of this length starts so the held point of its frame stays under the pointer. */
export function heldViewStart({ pointer, grab, minimum }: OverviewHold, length: number, duration: number): number {
   const share = Math.max(minimum, length / duration);
   return share < 1 ? clamp((pointer - grab * share) / (1 - share), 0, 1) * (duration - length) : 0;
}

export function minimumViewLength(duration: number): number {
   return Math.min(0.5, duration);
}

export function canZoom(length: number, duration: number, direction: 1 | -1): boolean {
   if (!(duration > 0 && length > 0)) return false;
   return direction > 0 ? length > minimumViewLength(duration) * 1.0001 : length < duration * 0.9999;
}

export function zoomLength(length: number, duration: number, direction: number): number {
   if (direction === 0) return duration;
   const percent = (100 * duration) / length;
   const next = direction > 0 ? zoomLevels.find((level) => level > percent + 0.001) : zoomLevels.findLast((level) => level < percent - 0.001);
   return clamp((100 * duration) / (next ?? (direction > 0 ? zoomLevels.at(-1)! : 100)), minimumViewLength(duration), duration);
}

export function visibleKeyframes(points: readonly number[], start: number, length: number, pxPerSecond: number): { ticks: number[]; opacity: number } {
   if (length <= 0) return { ticks: [], opacity: 1 };
   const first = lowerBound(points, start);
   const end = lowerBound(points, start + length, true);
   const count = end - first;
   const gap = count > 1 && pxPerSecond > 0 ? ((points[end - 1]! - points[first]!) / (count - 1)) * pxPerSecond : Infinity;
   const ticks: number[] = [];
   // Intraframe recordings can have hundreds of thousands of keyframes, so jump between ticks instead of scanning each one.
   for (let index = first; index < end;) {
      const point = points[index]!;
      ticks.push(point);
      index = Math.max(index + 1, lowerBound(points, point + length / 500));
   }
   return { ticks, opacity: clamp((gap - 8) / 8, 0, 1) };
}

const frameLevelFrames = 80;

export function frameLevelActive(viewLength: number, frameStep: number): boolean {
   return frameStep > 0 && viewLength / frameStep <= frameLevelFrames;
}

/** How far the playhead has settled onto its frame while zooming in: from 0, two doublings before frame level, to 1 once there. */
export function frameSettle(viewLength: number, frameStep: number): number {
   if (!(frameStep > 0 && viewLength > 0)) return 0;
   const share = clamp(1 - Math.log2(viewLength / frameStep / frameLevelFrames) / 2, 0, 1);
   return share * share * (3 - 2 * share);
}

/** Where the playhead rests once frames can be told apart: on the start of a frame, on the end of the video, or anywhere in the sound left after the last frame. */
export function restingTime(time: number, frame: number, frameStep: number, lastFrame: number, duration: number): number {
   if (time <= lastFrame) return frame;
   if (time >= duration - frameStep / 2) return duration;
   return time <= lastFrame + frameStep / 2 ? lastFrame : time;
}

export function quantizeToFrame(value: number, frameStep: number, min: number, max: number): number {
   return clamp(Math.round(value / frameStep) * frameStep, min, max);
}
