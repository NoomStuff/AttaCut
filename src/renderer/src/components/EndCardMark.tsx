import { faScissors } from "@fortawesome/free-solid-svg-icons";
import type { DetectedRange } from "../../../shared/media";
import type { Clip } from "../../../shared/types";
import { rangesInClips } from "../editor/model";
import { IconButton } from "./Controls";

import "./EndCardMark.css";

/** Shades the part of the last clip that would go, with the button that cuts it off. */
export function EndCardMark({ range, clips, x, pxPerSecond }: { range: DetectedRange; clips: Clip[]; x: (time: number) => string; pxPerSecond: number }) {
   const clip = clips.findLast((item) => rangesInClips([item], [range]).length);
   if (!clip) return null;
   const start = Math.max(range.start, clip.start);
   const width = (clip.end - start) * pxPerSecond;
   return (
      <div className="end-card" style={{ left: x(start), width }}>
         <span onPointerDown={(event) => event.stopPropagation()}>
            <IconButton command="cutEndCard" icon={faScissors} label="Cut off end card" />
         </span>
      </div>
   );
}
