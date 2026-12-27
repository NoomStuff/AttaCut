import { useMemo } from "react";
import { faScissors } from "@fortawesome/free-solid-svg-icons";
import type { DetectedRange } from "../../../shared/media";
import type { Clip } from "../../../shared/types";
import { rangesInClips } from "../editor/model";
import { useExitValue } from "../lib/motion";
import { IconButton } from "./Controls";

import "./EndCardMark.css";

/** Shades the part of the last clip that would go, with the button that cuts it off. */
export function EndCardMark({
   range,
   clips,
   x,
   pxPerSecond,
}: {
   range: DetectedRange | null;
   clips: Clip[];
   x: (time: number) => string;
   pxPerSecond: number;
}) {
   const clip = range && clips.findLast((item) => rangesInClips([item], [range]).length);
   const start = clip ? Math.max(range.start, clip.start) : null;
   const end = clip?.end ?? null;
   const part = useMemo(() => (start === null || end === null ? null : { start, end }), [start, end]);
   const last = useExitValue(part, 160).value;
   const shown = part ?? last;
   if (!shown) return null;
   return (
      <div className={`end-card${!part ? " closing" : ""}`} inert={!part} style={{ left: x(shown.start), width: (shown.end - shown.start) * pxPerSecond }}>
         <span onPointerDown={(event) => event.stopPropagation()}>
            <IconButton command="cutEndCard" icon={faScissors} label="Cut off end card" />
         </span>
      </div>
   );
}
