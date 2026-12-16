import type { PlaybackController } from "./controller";
import type { VideoPlayer } from "./player";
import type { PlaybackSeeker } from "./seeker";

export function connectPlayback(video: VideoPlayer, playback: PlaybackController, seeker: PlaybackSeeker, onFailure: (error: unknown) => void): () => void {
   let disposed = false;
   let starting = false;
   const start = () => {
      const state = playback.get();
      if (
         disposed ||
         starting ||
         seeker.getWaiting() ||
         state.intent !== "requested" ||
         state.failed ||
         !video.readyState ||
         video.source?.id !== state.sourceId
      )
         return;
      starting = true;
      void video
         .play()
         .catch((error: unknown) => {
            if (!disposed && playback.get() === state) onFailure(error);
         })
         .finally(() => {
            starting = false;
            if (playback.get() !== state) ready();
         });
   };
   const ready = () => queueMicrotask(start);
   const unsubscribe = playback.subscribe(ready);
   const unwatchSeek = seeker.subscribeWaiting(ready);
   video.addEventListener("loadedmetadata", ready);
   video.addEventListener("canplay", ready);
   ready();
   return () => {
      disposed = true;
      unsubscribe();
      unwatchSeek();
      video.removeEventListener("loadedmetadata", ready);
      video.removeEventListener("canplay", ready);
   };
}
