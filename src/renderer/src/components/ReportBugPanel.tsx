import { useState } from "react";
import { faArrowUpRightFromSquare } from "@fortawesome/free-solid-svg-icons";
import { Button, Modal } from "./Controls";
import { errorText } from "../lib/errors";

export function ReportBugPanel({ onClose }: { onClose: () => void }) {
   const [busy, setBusy] = useState(false);
   const [error, setError] = useState("");
   const report = () => {
      setBusy(true);
      setError("");
      void window.desktop.reportBug().then(onClose, (value: unknown) => {
         setBusy(false);
         setError(errorText(value));
      });
   };
   return (
      <Modal title="Report a bug" onClose={onClose} className="modal-small" closeDisabled={busy}>
         <div className="modal-body">
            <p>AttaCut saves a zip of its logs to Downloads and opens the bug form on GitHub. Drag the zip into the form.</p>
            <p className="muted">
               The zip holds what AttaCut did, your system and the open video's format details. It never holds video, and the names of your videos and exports
               are replaced.
            </p>
            {error && (
               <div className="inline-error" role="alert">
                  {error}
               </div>
            )}
         </div>
         <div className="modal-footer">
            <Button onClick={onClose} disabled={busy}>
               Cancel
            </Button>
            <Button variant="primary" icon={faArrowUpRightFromSquare} onClick={report} disabled={busy}>
               Save logs and open GitHub
            </Button>
         </div>
      </Modal>
   );
}
