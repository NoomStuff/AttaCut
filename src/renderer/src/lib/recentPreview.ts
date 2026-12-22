import { useEffect, useState } from "react";
import type { Clip } from "../../../shared/types";
import type { RecentEntry } from "../../../shared/recent";

export interface RecentPreview {
   image: string | null;
   clips: Clip[];
}

/** The frame it was left on when one is stored, else its first frame. */
async function picture(path: string, left: number): Promise<string | null> {
   return (left > 0 && (await window.desktop.thumbnail(path, left))) || window.desktop.thumbnail(path, 0, true);
}
async function readPreview({ path, kind }: RecentEntry): Promise<RecentPreview> {
   if (kind === "project") {
      const project = await window.desktop.peekProject(path);
      return { image: await picture(project.path, 0), clips: project.clips };
   }
   const session = await window.desktop.recentSession(path);
   return { image: await picture(path, session?.view?.time ?? 0), clips: session?.clips ?? [] };
}

export function useRecentPreview(item: RecentEntry): RecentPreview | null {
   const [preview, setPreview] = useState<RecentPreview | null>(null);
   useEffect(() => {
      if (item.missing) return;
      let current = true;
      readPreview(item).then(
         (value) => {
            if (current) setPreview(value);
         },
         () => undefined
      );
      return () => {
         current = false;
      };
   }, [item]);
   return preview;
}
