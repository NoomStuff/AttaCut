import { useSyncExternalStore } from "react";
import { faLink, faPlus, faTrash, faScissors, faRotateLeft, faRotateRight, faCamera, faArrowUpFromBracket } from "@fortawesome/free-solid-svg-icons";
import type { PlaybackClock } from "../playback/clock";
import type { CommandId, Commands } from "../editor/commands";
import { Button, IconButton } from "./Controls";

const shown: CommandId[] = ["add", "delete", "merge", "split", "undo", "redo", "frame", "export"];

export function TopActions({ commands, clock }: { commands: Commands; clock: PlaybackClock }) {
   // Re-renders only when command availability changes, not on every playback tick.
   useSyncExternalStore(clock.subscribe, () => shown.map((id) => (commands[id].enabled() ? 1 : 0)).join(""));
   return (
      <div className="top-actions">
         <div className="control-tray">
            <IconButton command="add" icon={faPlus} label="Add clip in gap" />
            <IconButton command="delete" icon={faTrash} label="Delete highlighted clip" />
            <IconButton command="merge" icon={faLink} label="Merge at playhead" />
            <Button icon={faScissors} command="split">
               Split
            </Button>
         </div>
         <div className="control-tray">
            <IconButton icon={faRotateLeft} label={commands.undo.label?.() ?? "Undo"} command="undo" />
            <IconButton icon={faRotateRight} label={commands.redo.label?.() ?? "Redo"} command="redo" />
         </div>
         <div className="control-tray export-tray">
            <IconButton command="frame" icon={faCamera} label="Export frame" />
            <Button variant="primary" icon={faArrowUpFromBracket} command="export" shortcut="">
               Export
            </Button>
         </div>
      </div>
   );
}
