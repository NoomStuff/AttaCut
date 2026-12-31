import { useId, useState } from "react";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { faChevronUp } from "@fortawesome/free-solid-svg-icons";
import type { ExportJob } from "../../../shared/types";
import { JobProgress } from "./JobProgress";

export function JobNotifications({
   jobs,
   currentJob,
   onDismiss,
   onClear,
   onError,
   onRetry,
   sourceId,
   onLocate,
   onReload,
}: {
   /** Newest first. */
   jobs: ExportJob[];
   currentJob: ExportJob | null;
   onDismiss: (id: string) => void;
   onClear: () => void;
   onError: (message: string) => void;
   onRetry: (job: ExportJob) => void;
   /** The open source. Locate and reload only apply to its own exports. */
   sourceId: string | null;
   onLocate: () => Promise<boolean>;
   onReload: () => void;
}) {
   const listId = useId();
   const [expanded, setExpanded] = useState(false);
   if (expanded && jobs.length < 2) setExpanded(false);
   if (!jobs.length) return null;
   const earlier = jobs.slice(1);
   const failed = earlier.filter((job) => job.items.some((item) => item.status === "failed")).length;
   return (
      <section
         className="job-notifications"
         aria-label="Exports"
         onKeyDown={(event) => {
            if (event.key !== "Escape" || !expanded) return;
            setExpanded(false);
            event.stopPropagation();
         }}
      >
         {earlier.length > 0 && (
            <div className="notification-header">
               <button className="notification-toggle" aria-expanded={expanded} aria-controls={listId} onClick={() => setExpanded(!expanded)}>
                  <FontAwesomeIcon icon={faChevronUp} />
                  <span>
                     {earlier.length} earlier {earlier.length === 1 ? "export" : "exports"}
                  </span>
                  {failed > 0 && <span className="notification-failed">{failed} failed</span>}
               </button>
               <button className="notification-clear" onClick={onClear}>
                  Clear all
               </button>
            </div>
         )}
         <div className="notification-list" id={listId}>
            {jobs.map((job, index) => {
               const hidden = index > 0 && !expanded;
               return (
                  <div key={job.id} className="notification-entry" data-job-id={job.id} data-hidden={hidden} inert={hidden}>
                     <JobProgress
                        job={job}
                        onDismiss={() => onDismiss(job.id)}
                        onError={onError}
                        onRetry={onRetry}
                        {...(job.sourceId && job.sourceId === sourceId ? { onLocate, onReload } : {})}
                        retryAvailable={currentJob?.id === job.id && !currentJob.running}
                     />
                  </div>
               );
            })}
         </div>
      </section>
   );
}
