import { faChevronLeft, faChevronRight } from "@fortawesome/free-solid-svg-icons";
import type { SyntheticEvent } from "react";
import type { FolderNeighbors } from "../../../shared/media";
import { IconButton } from "./Controls";

const keep = (event: SyntheticEvent) => event.stopPropagation();

/** Previous and next video in the folder, at the stage's edges. Clicks stay off the player behind them. */
export function FolderSteps({ folder }: { folder: FolderNeighbors | null }) {
   if (!folder?.previous && !folder?.next) return null;
   return (
      <div className="folder-steps" onClick={keep} onPointerDown={keep} onPointerUp={keep} onDoubleClick={keep} onWheel={keep}>
         {folder.previous && <IconButton command="previousFile" icon={faChevronLeft} label="Previous video" className="folder-step previous" />}
         {folder.next && <IconButton command="nextFile" icon={faChevronRight} label="Next video" className="folder-step next" />}
      </div>
   );
}
