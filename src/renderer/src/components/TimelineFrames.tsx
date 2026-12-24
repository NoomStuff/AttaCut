import type { CSSProperties } from "react";
import { primaryVideo } from "../../../shared/media";
import type { Clip, MediaSource } from "../../../shared/types";
import { clipGaps } from "../editor/model";
import { useStills } from "../lib/stills";
import { stageShape } from "../playback/stage";
import "./TimelineFrames.css";

const laneHeight = 40;
/** Upright videos show their middle, since whole they would be too narrow to read. */
const narrowest = 4 / 3;

/** The picture nearest `time`, which stands in while the right one decodes. */
function nearestStill(stills: ReadonlyMap<number, string>, time: number): string | undefined {
   const exact = stills.get(time);
   if (exact || !stills.size) return exact;
   return stills.get([...stills.keys()].reduce((best, other) => (Math.abs(other - time) < Math.abs(best - time) ? other : best)));
}

/** Pictures of the video over the timeline. They sit on fixed times, so panning reuses them, and each zoom doubles or halves their spacing. */
export function TimelineFrames({
   source,
   clips,
   start,
   length,
   width,
}: {
   source: MediaSource;
   clips: readonly Clip[];
   start: number;
   length: number;
   width: number;
}) {
   const { duration } = source;
   const stream = primaryVideo(source);
   const shape = stream ? stageShape(stream) : { width: 16, height: 9 };
   const aspect = shape.width / shape.height;
   const pictureSeconds = laneHeight * Math.max(narrowest, aspect) * (length / Math.max(1, width));
   const step = 2 ** Math.round(Math.log2(pictureSeconds));
   const first = Math.max(0, Math.floor(start / step));
   const last = Math.min(Math.ceil(duration / step), Math.ceil((start + length) / step));
   const tiles = width
      ? Array.from({ length: Math.max(0, last - first) }, (_, index) => {
           const from = (first + index) * step;
           const to = Math.min(duration, from + step);
           return { from, to, middle: (from + to) / 2 };
        })
      : [];
   const stills = useStills(
      source,
      tiles.map(({ middle }) => middle),
      step / 2,
      Math.round(laneHeight * 2 * Math.max(1, narrowest / aspect))
   );
   const place = (from: number, to: number): CSSProperties => ({ left: `${((from - start) / length) * 100}%`, width: `${((to - from) / length) * 100}%` });
   return (
      <div className="timeline-frames" aria-hidden="true">
         {tiles.map(({ from, to, middle }) => {
            const still = nearestStill(stills, middle);
            return (
               <span key={from} style={place(from, to)}>
                  {still && <img src={still} alt="" />}
               </span>
            );
         })}
         {clipGaps(clips, duration, 0.001).map((gap) => (
            <i key={gap.start} style={place(gap.start, gap.end)} />
         ))}
      </div>
   );
}
