import { useEffect, useState } from "react";
import type { MediaSource } from "../../../shared/types";
import { sourceFrames } from "./frames";

/** Where the last frame starts. It can stay up for longer than the others, as sound often outlasts the picture. */
export function useLastFrame(source: MediaSource | null, frameStep: number): number {
   const [found, setFound] = useState<{ id: string; time: number } | null>(null);
   useEffect(() => {
      if (!source) return;
      let active = true;
      sourceFrames(source).then(
         ({ frames }) => {
            if (active && frames.length) setFound({ id: source.id, time: frames.at(-1)! });
         },
         () => {}
      );
      return () => {
         active = false;
      };
   }, [source]);
   if (!source) return 0;
   return found?.id === source.id ? found.time : source.duration - frameStep;
}
