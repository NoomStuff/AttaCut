import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Preferences } from "../../../shared/types";
import type { CommandId, Commands } from "../editor/commands";
import type { PlaybackClock } from "../playback/clock";
import { NavDropdown } from "./NavDropdown";

/** Actions for the frame under the playhead. Only the clip edit that applies here is listed. */
function videoSections(commands: Commands): CommandId[][] {
   const enabled = (ids: CommandId[]) => ids.filter((id) => commands[id].enabled());
   const sections: CommandId[][] = [
      ["play"],
      enabled(["split", "merge", commands.delete.enabled() ? "delete" : "add"]),
      enabled(["setStart", "setEnd"]),
      ["frame", "reveal"],
      ["fullscreen"],
   ];
   return sections.filter((section) => section.length > 0);
}

export function VideoMenu({
   at,
   commands,
   clock,
   shortcuts,
   mac,
   close,
}: {
   at: { x: number; y: number } | null;
   commands: Commands;
   clock: PlaybackClock;
   shortcuts: Preferences["shortcuts"];
   mac: boolean;
   close: () => void;
}) {
   const root = useRef<HTMLDivElement>(null);
   // The last opening stays rendered while the menu fades out.
   const [shown, setShown] = useState<{ at: { x: number; y: number }; sections: CommandId[][] } | null>(null);
   if (at && shown?.at !== at) setShown({ at, sections: videoSections(commands) });
   // A click that dismisses the menu does nothing else, so closing it over the video doesn't start playback.
   const open = !!at;
   useEffect(() => {
      if (!open) return;
      const dismiss = (event: PointerEvent) => {
         if (root.current?.contains(event.target as Node)) return;
         const swallow = (click: MouseEvent) => {
            click.stopPropagation();
            click.preventDefault();
         };
         window.addEventListener("click", swallow, { capture: true, once: true });
         window.setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 600);
      };
      window.addEventListener("pointerdown", dismiss, true);
      return () => window.removeEventListener("pointerdown", dismiss, true);
   }, [open]);
   // Opens toward the room left in the window, like a native context menu.
   useLayoutEffect(() => {
      const element = root.current;
      const menu = element?.querySelector<HTMLElement>(".dropdown");
      if (!at || !element || !menu) return;
      const { width, height } = menu.getBoundingClientRect();
      const flipX = at.x + width > window.innerWidth - 8;
      const flipY = at.y + height > window.innerHeight - 8;
      element.style.left = `${Math.max(8, flipX ? at.x - width : at.x)}px`;
      element.style.top = `${Math.max(8, flipY ? at.y - height : at.y)}px`;
      menu.style.transformOrigin = `${flipX ? "right" : "left"} ${flipY ? "bottom" : "top"}`;
   }, [at]);
   return (
      <div ref={root} className="video-menu" data-menu style={{ left: shown?.at.x, top: shown?.at.y }}>
         <NavDropdown
            clock={clock}
            open={!!at}
            focusLast={false}
            sections={shown?.sections ?? []}
            commands={commands}
            shortcuts={shortcuts}
            mac={mac}
            close={close}
         />
      </div>
   );
}
