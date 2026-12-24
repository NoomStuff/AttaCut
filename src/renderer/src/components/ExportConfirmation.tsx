import { faArrowUpFromBracket } from "@fortawesome/free-solid-svg-icons";
import { substantialEncoding } from "../../../shared/export-policy";
import type { ExportPlan, Preferences } from "../../../shared/types";
import { Button, Modal } from "./Controls";

interface Question {
   title: string;
   body: string;
   confirm: string;
}

/** Asks about the most consequential part of the plan. The dialog lists the rest below it. */
function question(plan: ExportPlan, reencodes: boolean, target: string, trash: string): Question {
   if (plan.directoryMissing)
      return {
         title: "Create output folder?",
         body: `This folder does not exist. Create it and export ${target}?`,
         confirm: "Create folder and export",
      };
   if (plan.sourcePath)
      return {
         title: "Replace source video?",
         body: `The export takes the place of the video you opened, and the original moves to the ${trash}. The exported video opens when it is ready.${plan.existingPaths.length > 1 ? " The other listed files are replaced too." : ""}`,
         confirm: "Replace source and export",
      };
   if (plan.existingPaths.length === 1)
      return {
         title: "Replace existing file?",
         body: `This file already exists. Exporting replaces it and moves the old one to the ${trash}.`,
         confirm: "Replace and export",
      };
   if (plan.existingPaths.length)
      return {
         title: "Replace existing files?",
         body: `These files already exist. Exporting replaces them and moves the old ones to the ${trash}.`,
         confirm: "Replace and export",
      };
   if (reencodes)
      return {
         title: "Re-encode selected video?",
         body: "These cuts need more than a small section re-encoded.",
         confirm: "Re-encode and export",
      };
   return { title: "Export with media changes?", body: "This output format cannot preserve all source media.", confirm: "Export" };
}

export function ExportConfirmation({
   plan,
   leftOutAudio,
   mode,
   trash,
   count,
   starting,
   replaceSource,
   onReplaceSource,
   onCancel,
   onConfirm,
}: {
   plan: ExportPlan;
   leftOutAudio: string | null;
   mode: Preferences["exportMode"];
   /** What this system calls the place replaced files go. */
   trash: string;
   count: number;
   starting: boolean;
   replaceSource: boolean;
   onReplaceSource: (value: boolean) => void;
   onCancel: () => void;
   onConfirm: () => void;
}) {
   const reencodes = plan.items.some(substantialEncoding);
   const changes = [...new Set(plan.items.flatMap((item) => item.changes ?? []))];
   const { title, body, confirm } = question(plan, reencodes, mode === "combined" ? "the video" : count === 1 ? "the clip" : "the clips", trash);
   const paths = plan.directoryMissing ? [plan.directory] : plan.existingPaths;
   return (
      <Modal closeDisabled={starting} title={title} onClose={onCancel} className="export-confirmation">
         <div className="modal-body">
            <p>{body}</p>
            {reencodes && (
               <p>
                  Part of the video will be re-encoded, which takes longer and can lower its quality. Turn on Force lossless export under Advanced to avoid it.
               </p>
            )}
            {changes.map((change) => (
               <p key={change}>{change}</p>
            ))}
            {leftOutAudio && <p>{leftOutAudio}</p>}
            {paths.length > 0 && (
               <div className="export-conflicts">
                  {paths.map((path) => (
                     <div key={path}>{path}</div>
                  ))}
               </div>
            )}
            {plan.sourcePath && (
               <label className="export-source-confirm">
                  <input type="checkbox" checked={replaceSource} disabled={starting} onChange={(event) => onReplaceSource(event.target.checked)} />I understand
                  this replaces the original video
               </label>
            )}
         </div>
         <div className="modal-footer">
            <Button disabled={starting} onClick={onCancel}>
               Cancel
            </Button>
            <Button
               variant={plan.sourcePath || plan.existingPaths.length || reencodes || changes.length ? "danger" : "primary"}
               icon={faArrowUpFromBracket}
               disabled={starting || (!!plan.sourcePath && !replaceSource)}
               onClick={onConfirm}
            >
               {starting ? "Exporting…" : confirm}
            </Button>
         </div>
      </Modal>
   );
}
