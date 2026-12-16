import { editorReducer, emptyEditor } from "./model";
import type { EditAction, EditorState } from "./model";

/** The edit history outside React, so async work reads the current document instead of a stale render's. */
export class EditorStore {
   private state: EditorState = emptyEditor;
   private readonly listeners = new Set<() => void>();

   readonly get = (): EditorState => this.state;

   readonly dispatch = (action: EditAction): void => {
      const next = editorReducer(this.state, action);
      if (next === this.state) return;
      this.state = next;
      this.listeners.forEach((listener) => listener());
   };

   readonly subscribe = (listener: () => void): (() => void) => {
      this.listeners.add(listener);
      return () => {
         this.listeners.delete(listener);
      };
   };
}
