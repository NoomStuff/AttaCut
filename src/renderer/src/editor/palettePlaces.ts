import { clamp, formatTime } from "../../../shared/time";
import type { Clip } from "../../../shared/types";
import { timeEpsilon } from "./model";
import { evaluateTime } from "./timeExpression";
import type { TimeContext } from "./timeExpression";

export interface PalettePlace {
   key: "time" | "clip";
   label: string;
   detail: string;
   time: number;
   /** Set for a clip. */
   clip?: Clip;
}

/** Words need a sum after them, since "start" and "end" alone also search commands. */
const startsTime = /^(?:[\d.:+\-=]|(?:start|end|now|playhead)\s*[+\-*/])/i;

/** Reads a query as places in the video: a time or a sum from the playhead, and the number of a clip. */
export function palettePlaces(query: string, context: Omit<TimeContext, "value">, clips: readonly Clip[], duration: number): PalettePlace[] {
   const typed = query.trim();
   const places: PalettePlace[] = [];
   const typedTime = startsTime.test(typed) ? evaluateTime(typed, { ...context, value: context.playhead }) : null;
   if (typedTime !== null) {
      const time = clamp(typedTime, 0, duration);
      const moved = time - context.playhead;
      const beyond = Math.abs(time - typedTime) > timeEpsilon;
      const detail = beyond ? `The video is ${formatTime(duration)}` : `${moved < 0 ? "−" : "+"}${formatTime(Math.abs(moved))} from here`;
      places.push({ key: "time", label: `Go to ${formatTime(time)}`, detail, time });
   }
   const number = /^(?:clip\s*)?(\d+)$/i.exec(typed)?.[1];
   const clip = number ? clips[Number(number) - 1] : undefined;
   if (clip)
      places.push({
         key: "clip",
         label: `Go to clip ${Number(number)}`,
         detail: `${formatTime(clip.start)} to ${formatTime(clip.end)}`,
         time: clip.start,
         clip,
      });
   return places;
}
