import { useEffect, useState } from "react";
import type { DetectedRange, MediaSource } from "../../../shared/media";
import type { VideoPlayer } from "../playback/player";
import { afterIdle } from "./prefetch";

/** The branded page an app added to the end of a saved video. Looks for it a moment after the first frame shows, so stepping through a folder never waits on it. */
export function useEndCard(source: MediaSource | null, video: VideoPlayer): DetectedRange | null {
   const [found, setFound] = useState<{ id: string; range: DetectedRange } | null>(null);
   useEffect(() => {
      if (!source) return;
      let active = true;
      let cancelIdle = () => {};
      const look = async () => {
         // A failed look only means there is nothing to suggest.
         const start = await window.desktop.endCard(source.id).catch(() => null);
         if (active && start !== null) setFound({ id: source.id, range: { start, end: source.duration } });
      };
      const ready = () => {
         if (video.readyState < 2 || video.source?.id !== source.id) return;
         video.removeEventListener("loadeddata", ready);
         cancelIdle = afterIdle(() => void look());
      };
      video.addEventListener("loadeddata", ready);
      ready();
      return () => {
         active = false;
         cancelIdle();
         video.removeEventListener("loadeddata", ready);
      };
   }, [source, video]);
   return found && found.id === source?.id ? found.range : null;
}
