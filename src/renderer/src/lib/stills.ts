import { useEffect, useMemo, useRef, useState } from "react";
import { resolveFrameTime } from "../../../shared/frames";
import { primaryVideo, ticksAt } from "../../../shared/media";
import type { MediaSource } from "../../../shared/media";
import { drawUpright, stageShape } from "../playback/stage";
import { readSingleFrames } from "../skim/singleFrames";
import { spreadOrder } from "../skim/spreadOrder";
import { sourceFrames } from "./frames";

/** Pictures asked for at once. */
const batchSize = 12;
/** Zooming and panning ask for new times on every step, so decoding waits for them to settle. */
const settleMs = 120;
/** Pictures kept for later. The oldest ones go first. */
const kept = 400;

/**
 * Small pictures of the video around `times`, by time. They fill in as they decode, apart from the player. A keyframe up to
 * `slack` seconds away stands for its time, which decodes one picture instead of all since the last keyframe. Mount it anew
 * for another source.
 */
export function useStills(source: MediaSource, times: readonly number[], slack: number, height: number): ReadonlyMap<number, string> {
   const key = times.join(",");
   const wanted = useMemo(() => (key ? key.split(",").map(Number) : []), [key]);
   const [stills, setStills] = useState<ReadonlyMap<number, string>>(() => new Map());
   const latest = useRef(stills);
   latest.current = stills;
   useEffect(() => {
      const stream = primaryVideo(source);
      const missing = wanted.filter((time) => !latest.current.has(time));
      if (!stream || !missing.length) return;
      const control = new AbortController();
      const { signal } = control;
      const shape = stageShape(stream);
      const load = async () => {
         const canvas = document.createElement("canvas");
         canvas.height = height;
         canvas.width = Math.round((height * shape.width) / shape.height);
         const context = canvas.getContext("2d", { alpha: false })!;
         const { frames, keys } = await sourceFrames(source);
         const keyframes = new Map<number, number[]>();
         const exact = new Map<number, number[]>();
         for (const time of missing) {
            const keyframe = keys.length ? resolveFrameTime(keys, time, source.duration) : Infinity;
            const near = Math.abs(keyframe - time) <= slack;
            const ticks = ticksAt(source.clock, near ? keyframe : resolveFrameTime(frames, time, source.duration));
            const group = near ? keyframes : exact;
            group.set(ticks, [...(group.get(ticks) ?? []), time]);
         }
         for (const [group, mode] of [
            [keyframes, "0"],
            [exact, "1"],
         ] as const) {
            if (!group.size) continue;
            const all = [...group.keys()];
            const order = spreadOrder(all.length).map((index) => all[index]!);
            for (let from = 0; from < order.length; from += batchSize) {
               if (signal.aborted) return;
               const query = new URLSearchParams({ mode: "encode", exact: mode, height: String(height), times: order.slice(from, from + batchSize).join(",") });
               await readSingleFrames({
                  url: `media://skim/${encodeURIComponent(source.id)}?${query}`,
                  config: null,
                  origin: source.clock.origin,
                  signal,
                  onFrame: (ticks, frame) => {
                     drawUpright(context, frame, shape.turn, canvas);
                     const picture = canvas.toDataURL("image/jpeg", 0.85);
                     setStills((current) => {
                        const next = new Map(current);
                        for (const time of group.get(ticks) ?? []) next.set(time, picture);
                        for (const time of next.keys()) {
                           if (next.size <= kept) break;
                           if (!wanted.includes(time)) next.delete(time);
                        }
                        return next;
                     });
                  },
               });
            }
         }
      };
      const timer = window.setTimeout(() => void load().catch(() => undefined), settleMs);
      return () => {
         window.clearTimeout(timer);
         control.abort();
      };
   }, [source, wanted, slack, height]);
   return stills;
}
