import { useEffect, useState } from "react";
import type { MediaSource } from "../../../shared/types";
import type { VideoPlayer } from "../playback/player";
import { sourceFrames } from "../lib/frames";
import { afterIdle } from "../lib/prefetch";
import { Skimmer } from "./skimmer";

/** The open video's skimmer, made once its first frame shows so preparing pictures never delays opening. */
export function useSkimmer(source: MediaSource | null, video: VideoPlayer, enabled: boolean): Skimmer | null {
   const [skimmer, setSkimmer] = useState<Skimmer | null>(null);
   useEffect(() => {
      if (!source || !enabled) return;
      let current: Skimmer | null = null;
      let cancelled = false;
      let cancelIdle = () => {};
      const start = () => {
         if (video.readyState < 2 || video.source?.id !== source.id) return;
         video.removeEventListener("loadeddata", start);
         cancelIdle = afterIdle(() => {
            sourceFrames(source).then(
               (frames) => {
                  if (cancelled) return;
                  current = new Skimmer(source, video, frames);
                  setSkimmer(current);
               },
               () => undefined
            );
         }, 0);
      };
      video.addEventListener("loadeddata", start);
      start();
      return () => {
         cancelled = true;
         cancelIdle();
         video.removeEventListener("loadeddata", start);
         current?.dispose();
         setSkimmer(null);
      };
   }, [source, video, enabled]);
   return skimmer;
}
