import { useCallback, useMemo, useState } from "react";
import type { IconDefinition } from "@fortawesome/fontawesome-svg-core";
import { errorText } from "./errors";

export interface Notice {
   text: string;
   tone: "error" | "warning" | "info";
   action?: { label: string; icon: IconDefinition; run: () => void };
   /** Names the problem behind the notice, so solving it can clear the notice and a repeat replaces it. */
   key?: string;
   /** Returns after a newer notice is gone. Notices with an action always do. */
   sticky?: boolean;
   /** Leaves by itself even with an action, for a confirmation that only offers a shortcut. */
   passing?: boolean;
   /** Survives opening another video. Notices belong to the open video otherwise. */
   global?: boolean;
}
export interface ShownNotice extends Notice {
   id: number;
}
export interface Notices {
   show: (notice: Notice) => void;
   error: (value: unknown, options?: Partial<Notice>) => void;
   resolve: (key: string) => void;
   dismiss: (id: number) => void;
   /** Drops what was said about the video that is being left. */
   leaveVideo: () => void;
}

const confirmationMs = 6_000;

const lasting = (notice: Notice): boolean => !!notice.sticky || (!!notice.action && !notice.passing);

/** Only confirmations leave by themselves. The banner takes space above the video, so a problem that timed out would move the preview and could go unread. */
export function noticeLifetime(notice: Notice): number | null {
   return notice.tone === "info" && !lasting(notice) ? confirmationMs : null;
}

/** The newest notice shows. Lasting ones wait underneath and return once it is gone. */
export function addNotice(current: ShownNotice[], notice: ShownNotice): ShownNotice[] {
   return [...current.filter((item) => lasting(item) && item.text !== notice.text && (item.key === undefined || item.key !== notice.key)), notice];
}

let lastId = 0;

export function useNotices(): { notice: ShownNotice | null; notices: Notices } {
   const [list, setList] = useState<ShownNotice[]>([]);
   const show = useCallback((notice: Notice) => setList((current) => addNotice(current, { ...notice, id: ++lastId })), []);
   const notices = useMemo<Notices>(
      () => ({
         show,
         error: (value, options) => show({ text: errorText(value), tone: "error", ...options }),
         // Returning the same list skips a render, since saves resolve their notice each time they succeed.
         resolve: (key) => setList((current) => (current.some((item) => item.key === key) ? current.filter((item) => item.key !== key) : current)),
         dismiss: (id) => setList((current) => current.filter((item) => item.id !== id)),
         leaveVideo: () => setList((current) => (current.some((item) => !item.global) ? current.filter((item) => item.global) : current)),
      }),
      [show]
   );
   return { notice: list.at(-1) ?? null, notices };
}
