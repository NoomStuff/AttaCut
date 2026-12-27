import { useEffect, useState } from "react";
import type { EndCardVideo, MediaSource } from "../../../shared/types";

const lookers = 3;

export interface EndCardLook {
   open: EndCardVideo | null;
   /** In folder order. */
   others: EndCardVideo[];
   looking: boolean;
}

/**
 * The end cards of the open video and of the others in its folder. The look starts when the open video turns out to have
 * one, so there is something to offer by the time that card is cut off, and folders without end cards are never read.
 */
export function useEndCardRest(source: MediaSource | null, hasCard: boolean) {
   const [found, setFound] = useState<(EndCardLook & { path: string }) | null>(null);
   const path = hasCard ? (source?.path ?? null) : null;
   useEffect(() => {
      if (!path) return;
      let active = true;
      void (async () => {
         const near = await window.desktop.nearbyVideos(path);
         const videos = new Map<string, EndCardVideo>();
         let open: EndCardVideo | null = null;
         const show = (looking: boolean) => {
            if (active) setFound({ path, open, others: near.flatMap((item) => videos.get(item) ?? []), looking });
         };
         const waiting = [...near];
         const look = async () => {
            for (let next = waiting.shift(); next && active; next = waiting.shift()) {
               // A file that can't be read has nothing to offer.
               const video = await window.desktop.checkEndCard(next, true).catch(() => null);
               if (!video) continue;
               videos.set(next, video);
               show(true);
            }
         };
         if (near.length) open = await window.desktop.checkEndCard(path, false);
         await Promise.all(Array.from({ length: lookers }, look));
         show(false);
      })().catch(() => undefined);
      return () => {
         active = false;
         setFound(null);
         void window.desktop.clearEndCards();
      };
   }, [path]);
   return { found: found?.path === path ? found : null, forget: () => setFound(null) };
}
