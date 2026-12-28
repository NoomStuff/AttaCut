import { useEffect, useEffectEvent, useState } from "react";
import { faArrowUpFromBracket } from "@fortawesome/free-solid-svg-icons";
import { needsApproval } from "../../../shared/export-policy";
import type { EndCardPlan, EndCardStills, EndCardVideo } from "../../../shared/types";
import type { EndCardLook } from "../lib/endCardRest";
import { errorText } from "../lib/errors";
import { Button, Modal } from "./Controls";
import { ExportConfirmation } from "./ExportConfirmation";
import { NamePattern, type NameWarning } from "./NamePattern";

import "./EndCardWall.css";

function replaceWarning({ problem, originals, existingPaths }: EndCardPlan): NameWarning | null {
   if (problem) return { message: problem, tone: "danger" };
   if (originals.length)
      return { message: `Will replace ${originals.length === 1 ? "an original video" : `${originals.length} original videos`}`, tone: "danger" };
   if (existingPaths.length)
      return { message: `Will replace ${existingPaths.length === 1 ? "an existing file" : `${existingPaths.length} existing files`}`, tone: "warning" };
   return null;
}

/** Every cut at once: the last frame that stays, and the page that goes. A video is cut or left out. Only the file names can be changed here. */
export function EndCardWall({
   videos,
   looking,
   pattern,
   patternError,
   onPattern,
   trash,
   plan,
   onStart,
   onClose,
}: {
   videos: EndCardVideo[];
   looking: EndCardLook["looking"];
   pattern: string;
   patternError: string | null;
   onPattern: (value: string | null) => void;
   /** What this system calls the place replaced files go. */
   trash: string;
   plan: (ids: string[]) => Promise<EndCardPlan>;
   onStart: (plan: EndCardPlan, approved: boolean, left: string[]) => Promise<void>;
   onClose: () => void;
}) {
   const [left, setLeft] = useState<ReadonlySet<string>>(() => new Set());
   const [starting, setStarting] = useState(false);
   const [error, setError] = useState<string | null>(null);
   const chosen = videos.filter((video) => !left.has(video.id)).map((video) => video.id);
   const ready = chosen.length > 0 && !patternError && !starting;
   const [confirmation, setConfirmation] = useState<EndCardPlan | null>(null);
   const [replaceOriginals, setReplaceOriginals] = useState(false);
   const [warning, setWarning] = useState<NameWarning | null>(null);
   const check = useEffectEvent(() => plan(chosen));
   // Every new find would check all of them again. Export checks them too, so until the look is done only that does.
   const checking = ready && !looking && !confirmation;
   const selection = JSON.stringify([chosen, pattern]);
   // An error describes the videos and names it was about. New finds don't answer it.
   useEffect(() => setError(null), [left, pattern]);
   // The last answer stays while a new one is on its way, so the warning doesn't blink on every letter.
   useEffect(() => {
      if (!checking) return;
      let active = true;
      const show = (value: NameWarning | null) => active && setWarning(value);
      const timer = window.setTimeout(
         () =>
            void check().then(
               (value) => show(replaceWarning(value)),
               (value: unknown) => show({ message: errorText(value), tone: "danger" })
            ),
         250
      );
      return () => {
         active = false;
         window.clearTimeout(timer);
      };
   }, [checking, selection]);
   const start = async (approved?: EndCardPlan) => {
      if (!ready) return;
      setStarting(true);
      setError(null);
      try {
         const next = approved ?? (await plan(chosen));
         if (!approved && needsApproval(next)) {
            setReplaceOriginals(false);
            setConfirmation(next);
            setStarting(false);
            return;
         }
         await onStart(next, !!approved, [...left]);
      } catch (value) {
         setConfirmation(null);
         setError(errorText(value));
         setStarting(false);
      }
   };
   return (
      <>
         <Modal title="Cut off end cards" className="panel-modal end-card-wall" closeDisabled={starting} onClose={onClose} onEnter={() => void start()}>
            <div className="modal-body">
               <div className="end-card-pairs">
                  {videos.map((video) => (
                     <Pair
                        key={video.id}
                        video={video}
                        cut={!left.has(video.id)}
                        onToggle={() =>
                           setLeft((current) => {
                              const next = new Set(current);
                              if (!next.delete(video.id)) next.add(video.id);
                              return next;
                           })
                        }
                     />
                  ))}
               </div>
               {error && (
                  <div className="inline-error" role="alert">
                     {error}
                  </div>
               )}
            </div>
            <div className="modal-footer">
               <NamePattern
                  label="Video names"
                  value={pattern}
                  warning={patternError ? { message: patternError, tone: "danger" } : warning}
                  invalid={!!patternError}
                  disabled={starting}
                  onChange={onPattern}
               />
               {looking && (
                  <p className="end-card-look">
                     Looking for more: {looking.done.toLocaleString()} of {looking.total.toLocaleString()} checked
                  </p>
               )}
               <Button variant="primary" icon={faArrowUpFromBracket} disabled={!ready} onClick={() => void start()}>
                  {chosen.length === 1 ? "Export 1 video" : `Export ${chosen.length} videos`}
               </Button>
            </div>
         </Modal>
         {confirmation && (
            <ExportConfirmation
               plan={confirmation}
               originals={confirmation.originals.length}
               leftOutAudio={null}
               target="the videos"
               trash={trash}
               starting={starting}
               replaceSource={replaceOriginals}
               onReplaceSource={setReplaceOriginals}
               onCancel={() => setConfirmation(null)}
               onConfirm={() => void start(confirmation)}
            />
         )}
      </>
   );
}

function Pair({ video, cut, onToggle }: { video: EndCardVideo; cut: boolean; onToggle: () => void }) {
   const [stills, setStills] = useState<EndCardStills | null>(null);
   useEffect(() => {
      let active = true;
      window.desktop.endCardStills(video.id).then(
         (value) => {
            if (active) setStills(value);
         },
         () => undefined
      );
      return () => {
         active = false;
      };
   }, [video.id]);
   return (
      <button
         className="end-card-pair"
         aria-pressed={cut}
         aria-label={`Cut off the end card of ${video.name}`}
         title={video.name}
         onClick={(event) => {
            onToggle();
            // Enter exports after a click, instead of putting the video back.
            if (event.detail) event.currentTarget.closest("dialog")?.focus();
         }}
      >
         <span>{stills && <img src={stills.kept} alt="" />}</span>
         <span>{stills && <img src={stills.card} alt="" />}</span>
      </button>
   );
}
