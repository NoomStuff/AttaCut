import { useEffect, useRef } from "react";
import type { RefObject } from "react";
import type { MediaSource, Preferences, SavedSession, SessionView } from "../../../shared/types";
import type { EditorState } from "./model";
import { sessionFor } from "./session";
import { encodeSession } from "../../../shared/session-codec";
import { errorText } from "../lib/errors";
import type { Notices } from "../lib/notices";

/** A failed save stays up until the same save succeeds, whichever video is open by then. */
const lasting = { sticky: true, global: true } as const;

export function usePersistence({
   source,
   editor,
   restore,
   project,
   view,
   pendingProjectSave,
   preferences,
   ready,
   notices,
}: {
   source: MediaSource | null;
   editor: EditorState;
   restore: SavedSession | null;
   project: SavedSession["project"];
   /** Read at save time, so playhead and zoom changes don't re-render the editor. */
   view: () => SessionView | undefined;
   pendingProjectSave: RefObject<Promise<boolean> | null>;
   preferences: Preferences;
   ready: boolean;
   notices: Notices;
}): void {
   const viewRef = useRef(view);
   viewRef.current = view;
   const latestSnapshot = useRef({ preferences, session: () => null as SavedSession | null });
   latestSnapshot.current = { preferences, session: () => sessionFor(source, editor, restore, project, view()) };
   useEffect(() => {
      const flush = window.desktop.onFlush(() => {
         window.desktop.flushStarted();
         void (async () => {
            const pending = pendingProjectSave.current;
            const saved = await pending;
            const session = latestSnapshot.current.session();
            await window.desktop.flushState({
               preferences: latestSnapshot.current.preferences,
               session: session && encodeSession(session),
               closing: !!session?.project,
               cancelClose: !!pending && !saved,
            });
         })().catch((value: unknown) => notices.error(value, { key: "close", ...lasting }));
      });
      return () => {
         flush();
      };
   }, [pendingProjectSave, notices]);
   useEffect(() => {
      if (!ready) return;
      const timer = window.setTimeout(() => {
         void window.desktop.savePreferences(preferences).then(
            () => notices.resolve("save-preferences"),
            (value: unknown) => notices.error(`Your settings aren't saved. ${errorText(value)}`, { key: "save-preferences", ...lasting })
         );
      }, 100);
      return () => window.clearTimeout(timer);
   }, [preferences, ready, notices]);
   useEffect(() => {
      if (!source) return;
      const timer = window.setTimeout(() => {
         const snapshot = sessionFor(source, editor, null, project, viewRef.current());
         if (snapshot)
            void window.desktop.saveSession(encodeSession(snapshot)).then(
               () => notices.resolve("save-session"),
               (value: unknown) => notices.error(`Your cuts aren't saved. ${errorText(value)}`, { key: "save-session", ...lasting })
            );
      }, 500);
      return () => window.clearTimeout(timer);
   }, [source, editor, project, notices]);
}
