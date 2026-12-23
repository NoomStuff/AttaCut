import { audioStreams, primaryVideo } from "../../../shared/media";
import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import type { MediaSource } from "../../../shared/types";
import type { EditDocument } from "../editor/model";
import { gapAt, selectedClip } from "../editor/model";
import type { DraftStore } from "../editor/draftStore";
import type { PlaybackClock } from "../playback/clock";
import { formatTime } from "../../../shared/time";
import { evaluateTime, type TimeContext } from "../editor/timeExpression";
import { ClipDetails } from "./ClipDetails";
import { Button, IconButton } from "./Controls";
import {
   faPlay,
   faPause,
   faBackwardStep,
   faForwardStep,
   faSliders,
   faExpand,
   faMagnet,
   faMagnifyingGlassPlus,
   faMagnifyingGlassMinus,
} from "@fortawesome/free-solid-svg-icons";
import { SpeedPicker } from "./SpeedPicker";
import type { PlaybackSpeed } from "../playback/speed";
import { AudioPicker } from "./AudioPicker";
import { VolumeControl } from "./VolumeControl";
import { clipColor } from "../editor/colors";

function TimeInput({
   label,
   value,
   context,
   onChange,
}: {
   label: string;
   value: number;
   context: () => Omit<TimeContext, "value">;
   onChange: (value: number) => number;
}) {
   const [text, setText] = useState(formatTime(value));
   const [result, setResult] = useState<number | null>(null);
   const [feedback, setFeedback] = useState<string | null>(null);
   const feedbackId = useId();
   const cancelled = useRef(false);
   const focused = useRef(false);
   const dirty = useRef(false);
   const previousValue = useRef(value);
   useEffect(() => {
      if (previousValue.current === value) return;
      previousValue.current = value;
      if (focused.current && dirty.current) return;
      setText(formatTime(value));
   }, [value]);
   useEffect(() => {
      if (!feedback) return;
      const timer = window.setTimeout(() => setFeedback(null), 5000);
      return () => window.clearTimeout(timer);
   }, [feedback]);
   const evaluate = (typed: string) => evaluateTime(typed, { value, ...context() });
   const commit = () => {
      setResult(null);
      const parsed = cancelled.current ? null : evaluate(text);
      if (!cancelled.current && parsed === null) {
         setText(formatTime(value));
         setFeedback(`${label} unchanged. Try a time like 1:23.45, 90s or +5.`);
         dirty.current = false;
         return;
      }
      setFeedback(null);
      cancelled.current = false;
      dirty.current = false;
      const unchanged = [2, 6].some((precision) => text === formatTime(value, precision) || parsed === evaluate(formatTime(value, precision)));
      const actual = parsed === null || unchanged ? value : onChange(parsed);
      setText(formatTime(actual));
   };
   return (
      <>
         <input
            aria-label={`Clip ${label.toLowerCase()}`}
            value={text}
            aria-describedby={feedback ? feedbackId : undefined}
            title={formatTime(value, 6)}
            onChange={(event) => {
               const typed = event.target.value;
               setText(typed);
               // A plain time speaks for itself.
               setResult(/^[\d:.,]*$/.test(typed) ? null : evaluate(typed));
               dirty.current = true;
               setFeedback(null);
            }}
            onFocus={(event) => {
               focused.current = true;
               dirty.current = false;
               event.currentTarget.select();
            }}
            onBlur={() => {
               focused.current = false;
               commit();
            }}
            onKeyDown={(event) => {
               if (event.key === "Enter") event.currentTarget.blur();
               if (event.key === "Escape") {
                  cancelled.current = true;
                  setText(formatTime(value));
                  event.currentTarget.blur();
               }
            }}
         />
         {(feedback || result !== null) && (
            <span id={feedbackId} className="bubble time-feedback" role="status">
               {feedback ?? formatTime(result!)}
            </span>
         )}
      </>
   );
}
export function Transport({
   document,
   clock,
   draftStore,
   source,
   playing,
   speed,
   onSpeed,
   volume,
   muted,
   onVolume,
   onBoundary,
   onFullscreen,
   onSettings,
   audioIndices,
   onAudio,
   snapping,
   readingKeys,
   zoom,
}: {
   document: EditDocument;
   clock: PlaybackClock;
   /** Subscribes to the live handle-drag draft, which outranks the committed document. */
   draftStore: DraftStore;
   source: MediaSource;
   playing: boolean;
   speed: PlaybackSpeed;
   onSpeed: (speed: PlaybackSpeed) => void;
   volume: number;
   muted: boolean;
   onVolume: (value: number, restore: number) => void;
   onBoundary: (side: "start" | "end", value: number) => number;
   onFullscreen: () => void;
   onSettings: () => void;
   audioIndices: number[];
   onAudio: (indices: number[]) => void;
   snapping: boolean;
   readingKeys: boolean;
   zoom: number;
}) {
   // The live drag draft wins, so the readout does not flicker to the gap message mid-drag.
   const live = useSyncExternalStore(draftStore.subscribe, draftStore.get) ?? document;
   const clip = selectedClip(live);
   // A string, so playback re-renders this only when the playhead enters another gap.
   const gapKey = useSyncExternalStore(clock.subscribe, () => {
      const found = clip ? null : gapAt(live, clock.get(), source.duration);
      return found && `${found.start}:${found.end}`;
   });
   const [start, end] = clip ? [clip.start, clip.end] : (gapKey?.split(":").map(Number) ?? [0, source.duration]);
   const timeContext = () => ({ start: start!, end: end!, playhead: clock.getFrame(), frameRate: primaryVideo(source)?.frameRate || null });
   const subject = clip?.id ?? `gap:${gapKey}`;
   return (
      <div className="transport">
         <ClipDetails
            key={source.id}
            subject={subject}
            clip={clip ? { number: live.clips.indexOf(clip) + 1, color: clipColor(clip.color) } : null}
            total={live.clips.length}
            longest={formatTime(source.duration)}
            range={{ start: start!, end: end! }}
            start={
               clip ? (
                  <TimeInput key={subject} label="Start" value={clip.start} context={timeContext} onChange={(value) => onBoundary("start", value)} />
               ) : (
                  <time>{formatTime(start!)}</time>
               )
            }
            end={
               clip ? (
                  <TimeInput key={subject} label="End" value={clip.end} context={timeContext} onChange={(value) => onBoundary("end", value)} />
               ) : (
                  <time>{formatTime(end!)}</time>
               )
            }
            length={formatTime(end! - start!)}
         />
         <div className="playback-controls">
            <IconButton command="previous" icon={faBackwardStep} label="Previous cut" />
            <IconButton
               command="play"
               icon={playing ? faPause : faPlay}
               label={playing ? "Pause" : "Play"}
               className="play-button"
               // A data attribute, because rewriting className would wipe the flash and ripple classes.
               data-playing={playing ? "" : undefined}
            />
            <IconButton command="next" icon={faForwardStep} label="Next cut" />
         </div>
         <div className="transport-tools">
            <div className="audio-controls control-tray">
               <SpeedPicker speed={speed} onChange={onSpeed} />
               <AudioPicker tracks={audioStreams(source)} selected={audioIndices} onSelect={onAudio} />
               <VolumeControl volume={volume} muted={muted} onChange={onVolume} />
            </div>
            <div className="view-controls">
               <div className="zoom-controls control-tray" role="group" aria-label="Timeline zoom">
                  <IconButton command="zoomOut" icon={faMagnifyingGlassMinus} label="Zoom out" />
                  <Button shortcut="" command="fit" className="zoom-percent" aria-label="Fit timeline">
                     {Math.round(zoom)}%
                  </Button>
                  <IconButton command="zoomIn" icon={faMagnifyingGlassPlus} label="Zoom in" />
               </div>
               <div className="control-tray">
                  <IconButton
                     command="snap"
                     icon={faMagnet}
                     label="Snap to keyframes"
                     active={snapping}
                     aria-pressed={snapping}
                     aria-busy={readingKeys}
                     disabled={readingKeys}
                  />
                  <IconButton command="fullscreen" icon={faExpand} label="Fullscreen video" onClick={onFullscreen} />
                  <IconButton icon={faSliders} label="Settings" onClick={onSettings} shortcutFrom="options" />
               </div>
            </div>
         </div>
      </div>
   );
}
