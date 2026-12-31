import { useEffect, useMemo, useRef, useState } from "react";
import type { EndCardVideo, MediaSource } from "../../../shared/types";
import { FolderLook, type FolderFinds } from "./folderLook";

export interface EndCardLook {
   open: EndCardVideo | null;
   /** In folder order. */
   others: EndCardVideo[];
   looking: FolderFinds["looking"];
}

/**
 * The end cards of the open video and of the others in its folder. The look starts at the first open video that has one, so
 * folders without end cards are never read, and goes on until another folder is opened.
 */
export function useEndCardRest(source: MediaSource | null, hasCard: boolean, exportOpen: boolean) {
   const [folder, setFolder] = useState<{ directory: string; path: string } | null>(null);
   if (folder && source?.directory !== folder.directory) setFolder(null);
   else if (!folder && source && hasCard) setFolder({ directory: source.directory, path: source.path });

   const [finds, setFinds] = useState<FolderFinds | null>(null);
   const look = useRef<FolderLook | null>(null);
   useEffect(() => {
      if (!folder) return;
      const current = new FolderLook(folder.path, window.desktop, setFinds);
      look.current = current;
      return () => {
         current.stop();
         look.current = null;
         setFinds(null);
         void window.desktop.clearEndCards();
      };
   }, [folder]);
   useEffect(() => look.current?.setHurry(exportOpen), [folder, exportOpen]);

   // The open video is exported as it is in the editor, also when its trimmed file already exists.
   const [open, setOpen] = useState<{ sourceId: string; video: EndCardVideo | null; done: boolean } | null>(null);
   const sourceId = source?.id;
   const path = folder && hasCard ? source?.path : undefined;
   useEffect(() => {
      if (!path || !sourceId) return;
      let active = true;
      void window.desktop
         .checkEndCard(path, false)
         .catch(() => null)
         .then((video) => active && setOpen({ sourceId, video, done: false }));
      return () => {
         active = false;
         setOpen(null);
      };
   }, [path, sourceId]);

   const found = useMemo<EndCardLook | null>(() => {
      if (!finds || !open || open.sourceId !== sourceId) return null;
      const { video, done } = open;
      return { open: done ? null : video, others: finds.videos.filter(({ id }) => id !== video?.id), looking: finds.looking };
   }, [finds, open, sourceId]);
   /** These were exported or left out, so they aren't offered again. */
   const forget = (exported: string[], left: string[]) => {
      look.current?.forget(exported, left);
      setOpen((current) => current && { ...current, done: true });
   };
   return { found, forget };
}
