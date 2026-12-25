import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { VideoPlayer } from "../playback/player";
import type { MediaSource, Preferences } from "../../../shared/types";
import { formatTime } from "../../../shared/time";
import { frameTime } from "../lib/frames";
import { Button, IconButton, Modal } from "./Controls";
import { errorText } from "../lib/errors";
import { faCamera, faCheck, faChevronLeft, faChevronRight, faClone } from "@fortawesome/free-solid-svg-icons";
import { OutputDirectoryField } from "./OutputDirectoryField";
import { chosenDirectory, rememberDirectory } from "../export/directories";
import { DropdownSelect } from "./DropdownSelect";
import type { PlaybackClock } from "../playback/clock";
import type { PlaybackSeeker } from "../playback/seeker";

export function FramePanel({
   source,
   clock,
   seeker,
   video,
   preferences,
   onPreferences,
   onSaved,
   onClose,
}: {
   source: MediaSource;
   clock: PlaybackClock;
   seeker: PlaybackSeeker;
   video: VideoPlayer;
   preferences: Preferences;
   onPreferences: (value: Preferences) => void;
   onSaved: (path: string) => void;
   onClose: () => void;
}) {
   const [capturedTime, setCapturedTime] = useState<number | null>(null);
   const [ownName, setOwnName] = useState<string | null>(null);
   const name = ownName ?? (capturedTime === null ? "" : `${source.name.slice(0, -source.extension.length)}-${formatTime(capturedTime).replaceAll(":", "-")}`);
   const [round, setRound] = useState(0);
   const step = (direction: -1 | 1) => {
      if (capturedTime === null) return;
      void frameTime(source, capturedTime, direction)
         .then((time) => {
            if (time === capturedTime) return;
            seeker.seek(time);
            setRound((value) => value + 1);
         })
         .catch((value: unknown) => setError(errorText(value)));
   };
   const thumbnailRef = useRef<HTMLCanvasElement>(null);
   const [thumbnail, setThumbnail] = useState(false);
   const [error, setError] = useState<string | null>(null);
   useEffect(() => {
      let time: number | null = null;
      let captured = false;
      let closed = false;
      const capture = () => {
         if (captured || time === null || seeker.getWaiting() || video.seeking || video.readyState < 2 || !video.videoWidth) return;
         if (Math.abs(clock.currentFrame(video, false) - time) > 0.0001) return;
         captured = true;
         const canvas = thumbnailRef.current;
         if (!canvas) return;
         const scale = Math.min(1, 1200 / video.videoWidth, 675 / video.videoHeight);
         canvas.width = Math.round(video.videoWidth * scale);
         canvas.height = Math.round(video.videoHeight * scale);
         try {
            const context = canvas.getContext("2d");
            if (!context) return;
            context.drawImage(video.canvas, 0, 0, canvas.width, canvas.height);
            setThumbnail(true);
         } catch {
            // Export remains available when a preview cannot be captured.
         }
      };
      void seeker
         .captureTime()
         .then((resolved) => {
            if (closed) return;
            time = resolved;
            setCapturedTime(time);
            capture();
         })
         .catch((value: unknown) => {
            if (!closed) setError(errorText(value));
         });
      const unsubscribe = seeker.subscribeWaiting(capture);
      video.addEventListener("seeked", capture);
      video.addEventListener("loadeddata", capture);
      return () => {
         closed = true;
         unsubscribe();
         video.removeEventListener("seeked", capture);
         video.removeEventListener("loadeddata", capture);
      };
   }, [video, clock, seeker, source, round]);
   const [directory, setDirectory] = useState(preferences.outputDirectory || source.directory);
   const [format, setFormat] = useState(preferences.frameFormat);
   const [quality, setQuality] = useState(preferences.frameQuality);
   const [busy, setBusy] = useState(false);
   const keys = useEffectEvent((event: KeyboardEvent) => {
      const direction = { ",": -1, ".": 1, ArrowLeft: -1, ArrowRight: 1 }[event.key] as -1 | 1 | undefined;
      if (
         !direction ||
         busy ||
         event.ctrlKey ||
         event.altKey ||
         event.metaKey ||
         (event.target instanceof HTMLElement && event.target.closest("input, [role=option]"))
      )
         return;
      event.preventDefault();
      step(direction);
   });
   useEffect(() => {
      const listener = (event: KeyboardEvent) => keys(event);
      window.addEventListener("keydown", listener);
      return () => window.removeEventListener("keydown", listener);
   }, []);
   const ready = !busy && capturedTime !== null && !!name.trim() && !!directory.trim();
   const [copied, setCopied] = useState<number | null>(null);
   const copy = async () => {
      if (capturedTime === null) return;
      setError(null);
      try {
         await window.desktop.copyFrame(source.id, capturedTime);
         setCopied(capturedTime);
      } catch (value) {
         setError(errorText(value));
      }
   };
   const save = async () => {
      if (capturedTime === null) return;
      setBusy(true);
      setError(null);
      try {
         const path = await window.desktop.exportFrame({ sourceId: source.id, time: capturedTime, directory, name, format, quality });
         onPreferences({
            ...preferences,
            outputDirectory: chosenDirectory(directory, source.directory),
            recentDirectories: rememberDirectory(preferences.recentDirectories, directory, source.directory),
            frameFormat: format,
            frameQuality: quality,
         });
         onSaved(path);
         onClose();
      } catch (value) {
         setError(errorText(value));
      } finally {
         setBusy(false);
      }
   };
   return (
      <Modal
         title="Export frame"
         closeDisabled={busy}
         onClose={() => {
            if (!busy) onClose();
         }}
         onEnter={() => {
            if (ready) void save();
         }}
         className="modal-small frame-modal"
      >
         <div className="modal-body frame-body">
            <div className="frame-stage">
               <canvas
                  ref={thumbnailRef}
                  className="frame-thumbnail"
                  hidden={!thumbnail}
                  role="img"
                  aria-label={capturedTime === null ? "Frame preview" : `Frame at ${formatTime(capturedTime)}`}
               />
               <div className="frame-steps">
                  <IconButton icon={faChevronLeft} label="Previous frame" shortcut="," disabled={busy} onClick={() => step(-1)} />
                  <time>{capturedTime === null ? "Loading…" : formatTime(capturedTime, 3)}</time>
                  <IconButton icon={faChevronRight} label="Next frame" shortcut="." disabled={busy} onClick={() => step(1)} />
               </div>
            </div>
            <div className="field">
               <label className="field-label" htmlFor="frame-destination">
                  Save to
               </label>
               <OutputDirectoryField
                  id="frame-destination"
                  sourceDirectory={source.directory}
                  recent={preferences.recentDirectories}
                  label="Save frame to"
                  value={directory}
                  disabled={busy}
                  onChange={(value) => {
                     setDirectory(value);
                  }}
                  onError={(value) => setError(errorText(value))}
               />
            </div>
            <div className="frame-output-row">
               <label className="field">
                  <span className="field-label">Filename</span>
                  <input
                     aria-label="Frame filename"
                     disabled={busy}
                     value={name}
                     onChange={(event) => {
                        setOwnName(event.target.value);
                     }}
                  />
               </label>
               <div className="field">
                  <span className="field-label">Format</span>
                  <DropdownSelect
                     label="Image format"
                     disabled={busy}
                     options={[
                        { value: "png", label: "PNG" },
                        { value: "jpg", label: "JPEG" },
                     ]}
                     value={[format]}
                     onChange={([value]) => {
                        setFormat(value as "png" | "jpg");
                     }}
                     trigger={format === "png" ? "PNG" : "JPEG"}
                  />
               </div>
            </div>
            {format === "jpg" && (
               <label className="field">
                  <span className="field-label">Quality {quality}</span>
                  <input
                     aria-label="Image quality"
                     disabled={busy}
                     type="range"
                     min="1"
                     max="100"
                     value={quality}
                     onChange={(event) => {
                        setQuality(Number(event.target.value));
                     }}
                  />
               </label>
            )}
            {source.streams.some((stream) => ["smpte2084", "arib-std-b67"].includes(stream.colorTransfer)) && (
               <p className="muted">HDR is converted to standard colour for this image.</p>
            )}
            {error && (
               <div role="alert" className="inline-error">
                  {error}
               </div>
            )}
         </div>
         <div className="modal-footer">
            <Button
               variant="secondary"
               icon={copied === capturedTime && copied !== null ? faCheck : faClone}
               disabled={capturedTime === null}
               onClick={() => void copy()}
            >
               {copied === capturedTime && copied !== null ? "Copied" : "Copy"}
            </Button>
            <Button
               variant="primary"
               icon={faCamera}
               disabled={!ready}
               onClick={() => {
                  void save();
               }}
            >
               {busy ? "Exporting…" : "Export frame"}
            </Button>
         </div>
      </Modal>
   );
}
