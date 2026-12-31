import { useEffect, useMemo, useState } from "react";
import type { MediaSource } from "../../../shared/types";
import { EvenFrameGrid, FrameGrid } from "../editor/frameGrid";
import { sourceFrames } from "./frames";

/** The open source's frames, evenly spaced until they are listed. */
export function useFrameGrid(source: MediaSource | null, frameStep: number): FrameGrid {
   const [found, setFound] = useState<{ id: string; grid: FrameGrid } | null>(null);
   useEffect(() => {
      if (!source) return;
      let active = true;
      sourceFrames(source).then(
         ({ frames }) => {
            if (active && frames.length) setFound({ id: source.id, grid: new FrameGrid(frames, source.duration) });
         },
         () => {}
      );
      return () => {
         active = false;
      };
   }, [source]);
   const even = useMemo(() => new EvenFrameGrid(source?.duration ?? 0, frameStep), [source, frameStep]);
   return found && found.id === source?.id ? found.grid : even;
}
