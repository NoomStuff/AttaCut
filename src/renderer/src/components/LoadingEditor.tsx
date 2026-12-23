import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import {
   faBackwardStep,
   faChevronDown,
   faExpand,
   faForwardStep,
   faHeadphones,
   faMagnet,
   faMagnifyingGlassMinus,
   faMagnifyingGlassPlus,
   faPlay,
   faSliders,
   faVolumeHigh,
} from "@fortawesome/free-solid-svg-icons";
import type { IconDefinition } from "@fortawesome/fontawesome-svg-core";
import { useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import type { FolderNeighbors } from "../../../shared/media";
import type { Clip } from "../../../shared/editing";
import { formatTime } from "../../../shared/time";
import { ClipDetails } from "./ClipDetails";
import { clipColor } from "../editor/colors";
import type { OpeningEditor } from "../editor/useEditorSession";
import { useDockFade, useStagePush } from "../lib/stageStep";
import type { StageStep } from "../lib/stageStep";
import { FolderSteps } from "./FolderSteps";

function Control({ icon, label, className = "" }: { icon: IconDefinition; label: string; className?: string }) {
   return (
      <button type="button" className={`button quiet icon-button ${className}`} aria-label={label} disabled>
         <FontAwesomeIcon icon={icon} />
      </button>
   );
}

/** Placeholder for a time not known yet, sized like a real one so the layout does not shift. */
const unknownTime = "-:--.--";
/** Opens shorter than this show no progress at all. */
const slowOpenMs = 800;
/** The old dock stays for this long, since most videos open sooner and go straight to the editor. */
const dockWaitMs = 200;

/**
 * Draws the editor as it will look once the file opens, with the live timeline and transport
 * styles so the swap does not shift anything. Shows only what is known: a new video is one clip
 * across its full length, and a restored session or project has its cuts.
 */
export function LoadingEditor({
   label,
   opening,
   step = null,
   folder = null,
   opened = false,
}: {
   /** Shown while the app itself starts. An opening file shows its first frame when one is stored. */
   label?: string;
   opening: OpeningEditor | null;
   step?: StageStep | null;
   folder?: FolderNeighbors | null;
   /** The editor is ready below, and only the pictures still have to finish passing. */
   opened?: boolean;
}) {
   const frame = useRef<HTMLDivElement>(null);
   const outgoing = useRef<HTMLCanvasElement>(null);
   const dock = useRef<HTMLDivElement>(null);
   useStagePush(step, frame, outgoing);
   const [late, setLate] = useState<StageStep | null>(null);
   useEffect(() => {
      if (!step || opened) return;
      const timer = window.setTimeout(() => setLate(step), dockWaitMs);
      return () => window.clearTimeout(timer);
   }, [step, opened]);
   const held = !!step && late !== step;
   useDockFade(step, dock, !held);
   const [slow, setSlow] = useState<string | null>(null);
   const path = opening?.path;
   useEffect(() => {
      if (!path) return;
      const timer = window.setTimeout(() => setSlow(path), slowOpenMs);
      return () => window.clearTimeout(timer);
   }, [path]);
   const cuts = opening?.cuts ?? null;
   const whole = cuts === "whole";
   const clips: Clip[] = whole ? [{ id: "whole", start: 0, end: 1, color: 0 }] : (cuts?.clips ?? []);
   const selectedId = whole ? "whole" : (cuts?.selectedId ?? null);
   const duration = opening?.duration ?? null;
   // Older sessions do not store the length, so their last cut sets the scale.
   const span = whole ? 1 : duration || Math.max(0, ...clips.map((clip) => clip.end)) || 1;
   const selected = clips.find((clip) => clip.id === selectedId);
   const index = selected ? clips.indexOf(selected) : -1;
   // A new video's end is its length, which only the probe knows.
   const time = (value: number) => (whole && value > 0 ? unknownTime : formatTime(value));
   const percent = (value: number) => `${(Math.min(value, span) / span) * 100}%`;
   const width = (clip: Clip) => `${((Math.min(clip.end, span) - Math.min(clip.start, span)) / span) * 100}%`;
   return (
      <>
         <div className={`loading-preview${opening || step ? " opening" : ""}`}>
            <canvas ref={outgoing} className="stage-outgoing" hidden aria-hidden="true" />
            <div ref={frame} className="stage-frame">
               {opening?.poster && <img key={opening.poster} data-stage-poster className="stage-poster" src={opening.poster} alt="" aria-hidden="true" />}
            </div>
            {label && <span>{label}</span>}
            {path && slow === path && (
               <div className="preview-loading delayed">
                  <span className="spinner" aria-hidden="true" />
                  <span>Opening video…</span>
               </div>
            )}
            <FolderSteps folder={folder} />
         </div>
         <div ref={dock} className={`editor-dock loading-editor-dock${step ? " stepped" : ""}`} data-held={held || undefined} aria-hidden="true">
            <section className="timeline-section">
               <div className="timeline-viewport">
                  <div className="timeline-ruler">
                     <span className="ruler-tick major edge-start" style={{ left: 0 }}>
                        <em>0:00</em>
                     </span>
                     {duration !== null && (
                        <span className="ruler-tick major edge-end" style={{ left: "100%" }}>
                           <em>{formatTime(duration, 0)}</em>
                        </span>
                     )}
                  </div>
                  <div className="timeline-track">
                     <div className="excluded-track" />
                     {clips.map((clip, position) => (
                        <div
                           key={clip.id}
                           className={`clip-range${clip.id === selectedId ? " selected" : ""}`}
                           style={
                              {
                                 left: percent(clip.start),
                                 width: width(clip),
                                 "--clip-color": clipColor(clip.color),
                              } as CSSProperties
                           }
                        >
                           <span className="clip-number">{String(position + 1).padStart(2, "0")}</span>
                           <span className="clip-sides" />
                           <span className="trim-handle start" />
                           <span className="trim-handle end" />
                        </div>
                     ))}
                  </div>
                  <div className="playhead" style={{ left: 0 }}>
                     <span />
                     <i />
                  </div>
                  <div className="timeline-time">
                     <time>{formatTime(0)}</time>
                     <span>/</span>
                     <time>{duration === null ? unknownTime : formatTime(duration)}</time>
                  </div>
               </div>
            </section>
            <div className="transport">
               {selected ? (
                  <ClipDetails
                     subject={selected.id}
                     clip={{ number: index + 1, color: clipColor(selected.color) }}
                     total={clips.length}
                     longest={formatTime(duration ?? 0)}
                     range={selected}
                     start={<input value={time(selected.start)} readOnly tabIndex={-1} />}
                     end={<input value={time(selected.end)} readOnly tabIndex={-1} />}
                     length={whole ? unknownTime : formatTime(selected.end - selected.start)}
                  />
               ) : (
                  <div />
               )}
               <div className="playback-controls">
                  <Control icon={faBackwardStep} label="Previous cut" className="unavailable" />
                  <Control icon={faPlay} label="Play" className="play-button" />
                  <Control icon={faForwardStep} label="Next cut" />
               </div>
               <div className="transport-tools">
                  <div className="audio-controls control-tray">
                     <div className="speed-picker">
                        <button type="button" className="select-trigger" aria-label="Playback speed" disabled>
                           <span>1{"\u00d7"}</span>
                           <FontAwesomeIcon className="select-chevron" icon={faChevronDown} />
                        </button>
                     </div>
                     {/* Slot for the audio picker, which stays mounted but disabled for single-track sources. */}
                     <div className="audio-picker">
                        <button type="button" className="select-trigger unavailable" aria-label="Preview audio tracks" disabled>
                           <span>
                              <FontAwesomeIcon icon={faHeadphones} />
                              <b>All</b>
                           </span>
                        </button>
                     </div>
                     <Control icon={faVolumeHigh} label="Mute preview" />
                  </div>
                  <div className="view-controls">
                     <div className="zoom-controls control-tray">
                        <Control icon={faMagnifyingGlassMinus} label="Zoom out" className="unavailable" />
                        <button type="button" className="button quiet zoom-percent" disabled>
                           100%
                        </button>
                        <Control icon={faMagnifyingGlassPlus} label="Zoom in" />
                     </div>
                     <div className="control-tray">
                        <Control icon={faMagnet} label="Snap to keyframes" />
                        <Control icon={faExpand} label="Fullscreen video" />
                        <Control icon={faSliders} label="Settings" />
                     </div>
                  </div>
               </div>
            </div>
         </div>
      </>
   );
}
