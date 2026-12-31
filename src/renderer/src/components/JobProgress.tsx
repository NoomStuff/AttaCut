import { useEffect, useState } from "react";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { faArrowUpFromBracket, faBan, faCircleExclamation, faCheck, faXmark, faFolderOpen, faPlay, faRotateRight } from "@fortawesome/free-solid-svg-icons";
import type { ExportJob, ExportStage, JobItem } from "../../../shared/types";
import { formatTime } from "../../../shared/time";
import { Button } from "./Controls";
import { errorText } from "../lib/errors";
import { explainExportError } from "../lib/exportErrors";

const stageLabels: Partial<Record<ExportStage, string>> = {
   checking: "Checking",
   saving: "Saving",
   encoding: "Encoding",
   copying: "Copying",
   backup: "Backing up",
};

export function JobProgress({
   job,
   onDismiss,
   onError,
   onRetry,
   retryAvailable,
   onLocate,
   onReload,
}: {
   job: ExportJob;
   onDismiss: () => void;
   onError: (value: string) => void;
   onRetry: (value: ExportJob) => void;
   retryAvailable: boolean;
   onLocate?: () => Promise<boolean>;
   onReload?: () => void;
}) {
   const [hideSuccess, setHideSuccess] = useState(false);
   const [hideFailures, setHideFailures] = useState(false);
   const [showStage, setShowStage] = useState(false);
   useEffect(() => {
      setShowStage(false);
      if (!job.running) return;
      const timer = window.setTimeout(() => setShowStage(true), 3000);
      return () => window.clearTimeout(timer);
   }, [job.id, job.running]);
   const active = job.items.find((item) => item.status === "running");
   const completed = job.items.filter((item) => item.status === "completed");
   const failures = job.items.filter((item) => item.status === "failed" || item.status === "cancelled");
   const totalDuration = job.items.reduce((sum, item) => sum + (item.duration ?? 1), 0);
   const progress =
      job.items.reduce((sum, item) => sum + (item.duration ?? 1) * (["completed", "failed", "cancelled"].includes(item.status) ? 1 : item.progress), 0) /
      totalDuration;
   const dismissSuccess = () => {
      if (!failures.length || hideFailures) onDismiss();
      else setHideSuccess(true);
   };
   const dismissFailures = () => {
      if (!completed.length || hideSuccess) onDismiss();
      else setHideFailures(true);
   };
   const retry = () => {
      void window.desktop
         .retryExport(job.id)
         .then((value) => {
            setHideSuccess(false);
            setHideFailures(false);
            onRetry(value);
         })
         .catch((value: unknown) => onError(errorText(value)));
   };
   const locate = async () => {
      if ((await onLocate?.()) && retryAvailable) retry();
   };
   const openFirst = (action: "openOutput" | "revealOutput") => {
      const item = completed[0]!;
      void window.desktop[action](item.outputPath).catch((value: unknown) => onError(errorText(value)));
   };
   const failed = failures.some((item) => item.status === "failed");
   const single = failures.length === 1 ? failures[0] : undefined;
   const canRetry = retryAvailable && failures.some((item) => item.failure?.retryable !== false);
   const canLocate = onLocate && failures.some((item) => item.failure?.code === "source-moved");
   const canReload = onReload && failures.some((item) => item.failure?.code === "source-changed");
   const position = Math.max(
      0,
      job.items.findIndex((item) => item.status === "running")
   );
   const stage = showStage && active?.stage ? stageLabels[active.stage] : undefined;
   const names = completed.map((item) => item.name).join(", ");
   return (
      <div className="job-cards" aria-live="polite">
         {job.running && (
            <aside className="job-progress running">
               <div className="job-summary">
                  <FontAwesomeIcon className="job-summary-icon" icon={faArrowUpFromBracket} />
                  <div className="job-summary-text">
                     <strong>{job.items.length === 1 ? "Exporting video" : `Exporting ${position + 1} of ${job.items.length}`}</strong>
                     <small title={active?.name}>{stage ? `${stage} ${active!.name}` : active?.name}</small>
                  </div>
                  <span className="job-percent" aria-hidden="true">
                     {Math.floor(progress * 100)}%
                  </span>
                  <Button onClick={() => void window.desktop.cancelExport()}>Cancel</Button>
               </div>
               <progress aria-label="Export progress" max={1} value={progress} />
            </aside>
         )}
         {!job.running && completed.length > 0 && !hideSuccess && (
            <aside className="job-progress success">
               <div className="job-summary">
                  <FontAwesomeIcon className="job-summary-icon" icon={faCheck} />
                  <div className="job-summary-text">
                     <strong>{completed.length === 1 ? "Video exported" : `${completed.length} ${job.sourceId ? "clips" : "videos"} exported`}</strong>
                     <small title={names}>{names}</small>
                  </div>
                  <Dismiss label="Dismiss export status" onClick={dismissSuccess} />
               </div>
               <div className="job-actions">
                  {completed.length === 1 && (
                     <Button icon={faPlay} onClick={() => openFirst("openOutput")}>
                        Open file
                     </Button>
                  )}
                  <Button icon={faFolderOpen} onClick={() => openFirst("revealOutput")}>
                     Show in folder
                  </Button>
               </div>
            </aside>
         )}
         {!job.running && failures.length > 0 && !hideFailures && (
            <aside className={`job-progress ${failed ? "failure" : "cancelled"}`} role="alert">
               <div className="job-summary">
                  <FontAwesomeIcon className="job-summary-icon" icon={failed ? faCircleExclamation : faBan} />
                  <div className="job-summary-text">
                     <strong>{failed ? "Export failed" : "Export cancelled"}</strong>
                     <small title={single?.name}>{single ? single.name : `${failures.length} files were not exported`}</small>
                  </div>
                  <Dismiss label="Dismiss export errors" onClick={dismissFailures} />
               </div>
               {failed && (
                  <div className="job-failures">
                     {failures.map((item) => (
                        <Failure key={item.id} item={item} named={!single} />
                     ))}
                  </div>
               )}
               {(canLocate || canReload || canRetry) && (
                  <div className="job-actions">
                     {canLocate && (
                        <Button icon={faFolderOpen} onClick={() => void locate()}>
                           Locate video
                        </Button>
                     )}
                     {canReload && (
                        <Button icon={faRotateRight} onClick={onReload}>
                           Reload video
                        </Button>
                     )}
                     {canRetry && (
                        <Button icon={faRotateRight} onClick={retry}>
                           Retry
                        </Button>
                     )}
                  </div>
               )}
            </aside>
         )}
      </div>
   );
}

// A native title, because the tray's scroll area would clip the app's own tooltip.
function Dismiss({ label, onClick }: { label: string; onClick: () => void }) {
   return <Button className="icon-button" icon={faXmark} aria-label={label} title={label} onClick={onClick} />;
}

function Failure({ item, named }: { item: JobItem; named: boolean }) {
   const explanation =
      item.status === "cancelled"
         ? "Stopped before this file finished."
         : item.failure && !["unknown", "media"].includes(item.failure.code)
           ? item.failure.message
           : explainExportError(item.error);
   return (
      <div className="job-failure-item">
         {named && <b>{item.name}</b>}
         {item.start !== undefined && item.end !== undefined && (
            <small>
               Source {formatTime(item.start)} to {formatTime(item.end)}
            </small>
         )}
         <p>{explanation}</p>
         {item.error && item.error !== explanation && item.status !== "cancelled" && (
            <details>
               <summary>Technical details</summary>
               <pre>{item.error}</pre>
            </details>
         )}
      </div>
   );
}
