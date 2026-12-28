import { faArrowUpFromBracket } from "@fortawesome/free-solid-svg-icons";
import { substantialEncoding } from "../../../shared/export-policy";
import type { ExportPlan } from "../../../shared/types";
import { Button, Modal } from "./Controls";

interface Question {
   title: string;
   body: string;
   confirm: string;
}

/** Asks about the most consequential part of the plan. The dialog lists the rest below it. */
function question(plan: ExportPlan, originals: number, reencodes: boolean, target: string, trash: string): Question {
   if (plan.directoryMissing)
      return {
         title: "Create output folder?",
         body: `This folder does not exist. Create it and export ${target}?`,
         confirm: "Create folder and export",
      };
   if (originals > 1)
      return {
         title: `Replace ${originals} original videos?`,
         body: `The exports take the place of these videos, and the originals move to the ${trash}.${plan.existingPaths.length > originals ? " The other listed files are replaced too." : ""}`,
         confirm: "Replace originals and export",
      };
   if (originals && !plan.sourcePath)
      return {
         title: "Replace original video?",
         body: `The export takes the place of this video, and the original moves to the ${trash}.${plan.existingPaths.length > 1 ? " The other listed files are replaced too." : ""}`,
         confirm: "Replace original and export",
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
   originals = plan.sourcePath ? 1 : 0,
   leftOutAudio,
   target,
   trash,
   starting,
   replaceSource,
   onReplaceSource,
   onCancel,
   onConfirm,
}: {
   plan: ExportPlan;
   /** How many of the replaced files are a video that is being exported. */
   originals?: number;
   leftOutAudio: string | null;
   /** What is exported, like "the clips". */
   target: string;
   /** What this system calls the place replaced files go. */
   trash: string;
   starting: boolean;
   replaceSource: boolean;
   onReplaceSource: (value: boolean) => void;
   onCancel: () => void;
   onConfirm: () => void;
}) {
   const reencodes = plan.items.some(substantialEncoding);
   const backups = plan.backupPaths.length;
   const changes = [...new Set(plan.items.flatMap((item) => item.changes ?? []))];
   const { title, body, confirm } = question(plan, originals, reencodes, target, trash);
   const paths = plan.directoryMissing ? [plan.directory] : plan.existingPaths;
   return (
      <Modal closeDisabled={starting} title={title} onClose={onCancel} className="export-confirmation">
         <div className="modal-body">
            <p>{body}</p>
            {backups > 0 && (
               <p>
                  {backups > 1
                     ? `Files on a drive that can't keep deleted files are copied to this PC's ${trash} first. That can take a while, and restoring them puts them in your Videos folder.`
                     : `Its drive can't keep deleted files, so it's copied to this PC's ${trash} first. That can take a while, and restoring it puts it in your Videos folder.`}
               </p>
            )}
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
            {originals > 0 && (
               <label className="export-source-confirm">
                  <input type="checkbox" checked={replaceSource} disabled={starting} onChange={(event) => onReplaceSource(event.target.checked)} />I understand
                  this replaces the original {originals > 1 ? "videos" : "video"}
               </label>
            )}
         </div>
         <div className="modal-footer">
            <Button disabled={starting} onClick={onCancel}>
               Cancel
            </Button>
            <Button
               variant={originals || plan.existingPaths.length || reencodes || changes.length ? "danger" : "primary"}
               icon={faArrowUpFromBracket}
               disabled={starting || (originals > 0 && !replaceSource)}
               onClick={onConfirm}
            >
               {starting ? "Exporting…" : confirm}
            </Button>
         </div>
      </Modal>
   );
}
