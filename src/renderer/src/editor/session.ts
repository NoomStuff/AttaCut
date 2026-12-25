import type { MediaSource, SavedSession, SessionView } from "../../../shared/types";
import type { EditorState } from "./model";

export function sessionFor(
   source: MediaSource | null,
   editor: EditorState,
   restore: SavedSession | null,
   project?: SavedSession["project"],
   view?: SessionView
): SavedSession | null {
   if (!source) return restore;
   return {
      path: source.path,
      size: source.size,
      modified: source.modified,
      duration: source.duration,
      clips: editor.document.clips,
      selectedId: editor.document.selectedId,
      ...(editor.document.crop ? { crop: editor.document.crop } : {}),
      past: editor.past,
      future: editor.future,
      ...(view ? { view } : {}),
      ...(project ? { project } : {}),
   };
}
