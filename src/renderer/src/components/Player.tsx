import { audioStreams } from "../../../shared/media";
import type { FolderNeighbors } from "../../../shared/media";
import { useStagePush } from "../lib/stageStep";
import type { StageStep } from "../lib/stageStep";
import { FolderSteps } from "./FolderSteps";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties, WheelEvent as ReactWheelEvent } from "react";
import type { Clip, MediaSource } from "../../../shared/types";
import type { PlaybackClock } from "../playback/clock";
import { useClock } from "../playback/clock";
import { clipColor } from "../editor/colors";
import type { PlaybackController, PlaybackState } from "../playback/controller";
import type { PlaybackSeeker } from "../playback/seeker";
import type { VideoPlayer } from "../playback/player";
import { nextKeptTime } from "../playback/ranges";
import { useExitValue } from "../lib/motion";
import { connectPlayback } from "../playback/transport";
import { clamp, formatTime } from "../../../shared/time";
import { IconButton } from "./Controls";
import { SkimFrame } from "../skim/SkimView";
import type { Skimmer } from "../skim/skimmer";
import { SpeedPicker } from "./SpeedPicker";
import type { PlaybackSpeed } from "../playback/speed";
import { AudioPicker } from "./AudioPicker";
import { VolumeControl } from "./VolumeControl";
import type { PlayerFeedback } from "../playback/feedback";
import { continuesStreak, formatSkip } from "../playback/feedback";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import {
   faPlay,
   faPause,
   faBackwardStep,
   faForwardStep,
   faCompress,
   faBackward,
   faForward,
   faVolumeHigh,
   faVolumeLow,
   faVolumeOff,
   faVolumeXmark,
} from "@fortawesome/free-solid-svg-icons";

/** How long a press on the video waits before it counts as holding, which plays at double speed. */
const holdMs = 350;
/** Wheel travel per volume step: one notch of a mouse wheel. */
const wheelStep = 100;
/** A pause in wheel input this long starts a new gesture, so trackpad leftovers don't step later. */
const wheelGestureMs = 400;
const cueMs = 650;

export function Player({
   source,
   state,
   video,
   playback,
   clock,
   clips,
   keptOnly,
   speed,
   onSpeed,
   volume,
   muted,
   onPlaying,
   onFailure,
   audioIndices,
   onAudio,
   onVolume,
   onSeek,
   seeker,
   fullscreen,
   returningFromFullscreen,
   onFullscreenReturnEnd,
   onSetFullscreen,
   onTogglePlay,
   feedback,
   onStepVolume,
   poster,
   step,
   folder,
   onContextMenu,
   skimmer,
}: {
   skimmer: Skimmer | null;
   source: MediaSource;
   state: PlaybackState;
   video: VideoPlayer;
   playback: PlaybackController;
   clock: PlaybackClock;
   clips: Clip[];
   keptOnly: boolean;
   speed: PlaybackSpeed;
   onSpeed: (speed: PlaybackSpeed) => void;
   volume: number;
   muted: boolean;
   onPlaying: (playing: boolean) => void;
   onFailure: (error: unknown) => void;
   audioIndices: number[];
   onAudio: (indices: number[]) => void;
   onVolume: (value: number, restore: number) => void;
   onSeek: (time: number) => void;
   seeker: PlaybackSeeker;
   fullscreen: boolean;
   returningFromFullscreen: boolean;
   onFullscreenReturnEnd: () => void;
   onSetFullscreen: (value: boolean) => void;
   onTogglePlay: () => void;
   feedback: PlayerFeedback;
   onStepVolume: (direction: -1 | 1) => void;
   /** A still of the first frame that covers the stage until the video shows one. */
   poster: string | null;
   step: StageStep | null;
   folder: FolderNeighbors | null;
   onContextMenu: (at: { x: number; y: number }) => void;
}) {
   const { intent, failed, showWait: waitForPlay } = state;
   const playing = intent === "playing";
   const playActive = intent !== "paused";
   const [frameReady, setFrameReady] = useState(() => video.readyState >= 2 && video.source?.id === source.id);
   const playbackFailure = useEffectEvent(onFailure);
   const playingChanged = useEffectEvent(onPlaying);
   useEffect(() => connectPlayback(video, playback, seeker, (error) => playbackFailure(error)), [video, playback, seeker]);
   useEffect(() => {
      const ready = () => {
         if (video.readyState >= 2 && video.source?.id === source.id) setFrameReady(true);
      };
      const fail = () => playbackFailure(video.error);
      video.addEventListener("loadeddata", ready);
      video.addEventListener("error", fail);
      ready();
      return () => {
         video.removeEventListener("loadeddata", ready);
         video.removeEventListener("error", fail);
      };
   }, [video, source.id]);
   const previewLoading = !failed && !frameReady;
   // Captured once: a later step belongs to the next player.
   const [arrival] = useState(step);
   const stageFrame = useRef<HTMLDivElement>(null);
   const outgoing = useRef<HTMLCanvasElement>(null);
   useStagePush(arrival, stageFrame, outgoing);
   // The still leaves once the video fades in, so a later reload shows the held frame, not an old first frame.
   const [posterRetired, setPosterRetired] = useState(false);
   useEffect(() => {
      if (!frameReady || posterRetired) return;
      const timer = window.setTimeout(() => setPosterRetired(true), 200);
      return () => window.clearTimeout(timer);
   }, [frameReady, posterRetired]);
   const showPoster = !!poster && !posterRetired;
   const seekingFrame = useSyncExternalStore(seeker.subscribeWaiting, seeker.getWaiting);
   const frameProgress = useSyncExternalStore(seeker.subscribeProgress, seeker.getProgress);
   const [waitingForPlayback, setWaitingForPlayback] = useState(false);
   const blocked = !failed && (seekingFrame || waitForPlay || waitingForPlayback);
   const [showBlocked, setShowBlocked] = useState(false);
   const blockedPresence = useExitValue(
      showBlocked && blocked ? (seekingFrame ? "Loading frame…" : previewLoading ? "Loading video…" : "Waiting for playback…") : null,
      240
   );
   // Fullscreen follows the native window at once. Return motion plays in the preview with the same video and frame.
   const inFullscreen = fullscreen;
   const [controlsShown, setControlsShown] = useState(true);
   const idleTimer = useRef(0);
   const wake = useCallback(() => {
      setControlsShown(true);
      window.clearTimeout(idleTimer.current);
      idleTimer.current = window.setTimeout(() => setControlsShown(false), 2600);
   }, []);
   useEffect(() => () => window.clearTimeout(idleTimer.current), []);
   useEffect(() => {
      if (!inFullscreen || !playing) {
         window.clearTimeout(idleTimer.current);
         setControlsShown(true);
         return;
      }
      wake();
      return () => window.clearTimeout(idleTimer.current);
   }, [inFullscreen, playing, wake]);
   useEffect(() => {
      if (!inFullscreen) return;
      const escape = (event: KeyboardEvent) => {
         if (event.key === "Escape") onSetFullscreen(false);
      };
      window.addEventListener("keydown", escape);
      return () => window.removeEventListener("keydown", escape);
   }, [inFullscreen, onSetFullscreen]);
   const latest = useRef({ clips, keptOnly });
   latest.current = { clips, keptOnly };
   useEffect(() => {
      if (!blocked) {
         setShowBlocked(false);
         return;
      }
      // A requested play shows no response until frames move, so its wait appears sooner than a paused load's.
      const timer = window.setTimeout(() => setShowBlocked(true), playActive ? 300 : 1000);
      return () => window.clearTimeout(timer);
      // A landed frame restarts the wait, so skimming never reads as a stall.
   }, [blocked, frameProgress, playActive]);
   useEffect(() => seeker.attach(video), [seeker, video]);
   useEffect(() => {
      const started = () => {
         playingChanged(true);
         setWaitingForPlayback(false);
      };
      const waiting = () => {
         if (!video.paused) setWaitingForPlayback(true);
      };
      const stopped = () => {
         playingChanged(false);
         setWaitingForPlayback(false);
         // A pause holds the picture on screen, which can trail the running clock by a frame.
         if (!video.seeking && !seeker.pending) clock.set(video.currentTime);
      };
      const ended = () => {
         if (playback.previewEnd === null) playback.reachedEnd = true;
      };
      video.addEventListener("playing", started);
      video.addEventListener("waiting", waiting);
      video.addEventListener("pause", stopped);
      video.addEventListener("ended", ended);
      return () => {
         video.removeEventListener("playing", started);
         video.removeEventListener("waiting", waiting);
         video.removeEventListener("pause", stopped);
         video.removeEventListener("ended", ended);
      };
   }, [video, playback, seeker, clock]);
   useEffect(() => {
      const presented = () => {
         if (!video.seeking) clock.displayFrame(video.currentSrc, video.frameTime);
      };
      video.addEventListener("frame", presented);
      return () => video.removeEventListener("frame", presented);
   }, [clock, video]);
   useEffect(() => {
      let frame = 0;
      const update = () => {
         if (!video.paused && video.readyState >= 2 && !video.seeking && !seeker.pending) {
            if (playback.previewEnd !== null && video.currentTime >= playback.previewEnd) {
               video.pause();
               seeker.seek(playback.previewEnd);
               playback.previewEnd = null;
            } else if (playback.previewEnd === null && latest.current.keptOnly && latest.current.clips.length) {
               const next = nextKeptTime(latest.current.clips, video.currentTime);
               if (next === null) {
                  seeker.seek(latest.current.clips.at(-1)!.end);
                  playback.reachedEnd = true;
               } else if (next !== video.currentTime) seeker.seek(next, true);
            }
         }
         if (!video.paused && video.readyState > 0 && !video.seeking && !seeker.pending) clock.set(video.currentTime);
         if (!video.paused) frame = requestAnimationFrame(update);
      };
      const start = () => {
         cancelAnimationFrame(frame);
         frame = requestAnimationFrame(update);
      };
      const stop = () => cancelAnimationFrame(frame);
      video.addEventListener("play", start);
      video.addEventListener("pause", stop);
      video.addEventListener("ended", stop);
      if (!video.paused) start();
      return () => {
         stop();
         video.removeEventListener("play", start);
         video.removeEventListener("pause", stop);
         video.removeEventListener("ended", stop);
      };
   }, [clock, playback, video, seeker]);
   useEffect(() => {
      video.volume = volume;
      video.muted = muted;
   }, [volume, muted, video]);
   useLayoutEffect(() => {
      video.playbackRate = speed;
   }, [speed, video]);
   // Skips and volume steps that arrive while a cue shows update it in place.
   const [flash, setFlash] = useState<{ id: number; playing: boolean } | null>(null);
   const [skip, setSkip] = useState<{ streak: number; pulse: number; seconds: number } | null>(null);
   const [level, setLevel] = useState<{ streak: number; percent: number } | null>(null);
   const skipPresence = useExitValue(skip, 320);
   const levelPresence = useExitValue(level, 200);
   useEffect(() => {
      let streak: { id: number; seconds: number; at: number } | null = null;
      let skipTimer = 0;
      let levelTimer = 0;
      let levelStreak = 0;
      const unsubscribe = feedback.subscribe((cue) => {
         const now = performance.now();
         if (cue.kind === "play") {
            setFlash({ id: now, playing: cue.playing });
         } else if (cue.kind === "skip") {
            streak = continuesStreak(streak, cue.seconds, now)
               ? { id: streak!.id, seconds: streak!.seconds + cue.seconds, at: now }
               : { id: now, seconds: cue.seconds, at: now };
            const current = streak;
            setSkip({ streak: current.id, pulse: now, seconds: current.seconds });
            window.clearTimeout(skipTimer);
            skipTimer = window.setTimeout(() => setSkip(null), cueMs);
         } else {
            if (!levelTimer) levelStreak = now;
            const id = levelStreak;
            setLevel({ streak: id, percent: cue.percent });
            window.clearTimeout(levelTimer);
            levelTimer = window.setTimeout(() => {
               levelTimer = 0;
               setLevel(null);
            }, cueMs);
         }
      });
      return () => {
         unsubscribe();
         window.clearTimeout(skipTimer);
         window.clearTimeout(levelTimer);
      };
   }, [feedback]);
   // Releasing a hold must not count as a click.
   const [boosted, setBoosted] = useState(false);
   const boostPresence = useExitValue(boosted ? Math.max(2, speed) : null, 200);
   const hold = useRef<{ timer: number; boosted: boolean; swallowClick: boolean }>({ timer: 0, boosted: false, swallowClick: false });
   const speedRef = useRef(speed);
   speedRef.current = speed;
   const endHold = useCallback(() => {
      window.clearTimeout(hold.current.timer);
      hold.current.timer = 0;
      if (!hold.current.boosted) return false;
      hold.current.boosted = false;
      setBoosted(false);
      video.playbackRate = speedRef.current;
      return true;
   }, [video]);
   useEffect(() => () => void endHold(), [endHold]);
   // Ignore the second click of a double-click that began elsewhere, like the file that opened this video.
   const press = useRef({ at: 0, paired: false });
   const wheel = useRef({ travel: 0, at: 0 });
   const wheelVolume = (event: ReactWheelEvent<HTMLDivElement>) => {
      if (event.ctrlKey || event.metaKey || !event.deltaY || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      if (event.target instanceof Element && event.target.closest(".fullscreen-bar")) return;
      const delta = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? event.deltaY * 33 : event.deltaY;
      const now = performance.now();
      // Reversing or pausing restarts the count, so a step never needs undoing.
      if (now - wheel.current.at > wheelGestureMs || Math.sign(wheel.current.travel) !== Math.sign(delta)) wheel.current.travel = 0;
      wheel.current.at = now;
      wheel.current.travel += delta;
      while (Math.abs(wheel.current.travel) >= wheelStep) {
         onStepVolume(wheel.current.travel < 0 ? 1 : -1);
         wheel.current.travel -= Math.sign(wheel.current.travel) * wheelStep;
      }
   };
   const stageClass = [
      "player-stage",
      !frameReady && !failed && !showPoster ? "pending" : "",
      inFullscreen ? "fullscreen" : "",
      returningFromFullscreen ? "fullscreen-returning" : "",
      inFullscreen && !controlsShown ? "no-controls" : "",
   ]
      .filter(Boolean)
      .join(" ");
   const audioTracks = audioStreams(source);
   return (
      <div
         className={stageClass}
         onAnimationEnd={(event) => {
            if (event.target === event.currentTarget && event.animationName === "fullscreen-return") onFullscreenReturnEnd();
         }}
         onPointerMove={inFullscreen ? wake : undefined}
         onPointerDown={(event) => {
            if (event.button !== 0 || (event.target instanceof Element && event.target.closest(".fullscreen-bar"))) return;
            const now = performance.now();
            press.current = { at: now, paired: now - press.current.at < 500 };
            hold.current.swallowClick = false;
            if (video.paused) return;
            window.clearTimeout(hold.current.timer);
            hold.current.timer = window.setTimeout(() => {
               hold.current.timer = 0;
               if (video.paused) return;
               hold.current.boosted = true;
               video.playbackRate = Math.max(2, speedRef.current);
               setBoosted(true);
            }, holdMs);
         }}
         onPointerUp={() => {
            if (endHold()) hold.current.swallowClick = true;
         }}
         onPointerCancel={endHold}
         onPointerLeave={() => {
            endHold();
            // A pointer leaving fullscreen has left the window, so nothing is waiting on the controls.
            if (inFullscreen && playing) {
               window.clearTimeout(idleTimer.current);
               setControlsShown(false);
            }
         }}
         onDragStart={endHold}
         onWheel={wheelVolume}
         onClick={(event) => {
            if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
            if (hold.current.swallowClick) {
               hold.current.swallowClick = false;
               return;
            }
            if (event.detail > 1 && !press.current.paired) return;
            onTogglePlay();
            feedback.show({ kind: "play", playing: playback.get().intent !== "paused" });
            if (inFullscreen) wake();
         }}
         onDoubleClick={() => {
            if (press.current.paired) onSetFullscreen(!inFullscreen);
         }}
         onContextMenu={(event) => {
            if (event.target instanceof Element && event.target.closest(".fullscreen-bar")) return;
            event.preventDefault();
            endHold();
            onContextMenu({ x: event.clientX, y: event.clientY });
         }}
      >
         <canvas ref={outgoing} className="stage-outgoing" hidden aria-hidden="true" />
         <div ref={stageFrame} className="stage-frame">
            {showPoster && poster && <img data-stage-poster className="stage-poster" src={poster} alt="" aria-hidden="true" />}
            <PlayerSurface video={video} ready={frameReady} label={source.name} />
         </div>
         {skimmer && <SkimFrame skimmer={skimmer} />}
         <FolderSteps folder={folder} />
         {blockedPresence.mounted && (
            <div className={`preview-loading delayed${blockedPresence.closing ? " closing" : ""}`} role="status" aria-hidden={blockedPresence.closing}>
               <span className="spinner" aria-hidden="true" />
               <span>{blockedPresence.value}</span>
            </div>
         )}
         {flash && (
            <span key={flash.id} className="player-flash" aria-hidden="true" onAnimationEnd={() => setFlash(null)}>
               <FontAwesomeIcon icon={flash.playing ? faPlay : faPause} />
            </span>
         )}
         {skipPresence.value && (
            <span
               key={skipPresence.value.streak}
               className={`player-skip${skipPresence.closing ? " closing" : ""}`}
               data-side={skipPresence.value.seconds < 0 ? "back" : "forward"}
               aria-hidden="true"
            >
               <span className="player-skip-mark">
                  <FontAwesomeIcon key={skipPresence.value.pulse} icon={skipPresence.value.seconds < 0 ? faBackward : faForward} />
               </span>
               <span key={skipPresence.value.pulse} className="player-skip-amount">
                  {formatSkip(skipPresence.value.seconds)}
               </span>
            </span>
         )}
         {levelPresence.value && !boostPresence.value && (
            <span key={levelPresence.value.streak} className={`player-pill${levelPresence.closing ? " closing" : ""}`} aria-hidden="true">
               <FontAwesomeIcon
                  icon={
                     levelPresence.value.percent === 0
                        ? faVolumeXmark
                        : levelPresence.value.percent < 33
                          ? faVolumeOff
                          : levelPresence.value.percent < 67
                            ? faVolumeLow
                            : faVolumeHigh
                  }
                  fixedWidth
               />
               <span className="player-level-track">
                  <i style={{ transform: `scaleX(${levelPresence.value.percent / 100})` }} />
               </span>
               <span className="player-level-value">{levelPresence.value.percent}%</span>
            </span>
         )}
         {boostPresence.value && (
            <span
               className={`player-pill player-boost${boostPresence.closing ? " closing" : ""}`}
               role="status"
               aria-label={`Playing at ${boostPresence.value}× speed`}
            >
               <span className="player-boost-arrows" aria-hidden="true">
                  <FontAwesomeIcon icon={faPlay} />
                  <FontAwesomeIcon icon={faPlay} />
               </span>
               {boostPresence.value}×
            </span>
         )}
         {inFullscreen && (
            <div className={`fullscreen-controls${controlsShown ? "" : " hidden"}`}>
               <div className="fullscreen-bar" onClick={(event) => event.stopPropagation()} onDoubleClick={(event) => event.stopPropagation()}>
                  <FullscreenProgress clock={clock} duration={source.duration} clips={clips} onSeek={onSeek} />
                  <div className="fullscreen-row">
                     <div className="fullscreen-group">
                        <IconButton
                           command="play"
                           icon={playActive ? faPause : faPlay}
                           label={playActive ? "Pause" : "Play"}
                           className="play-button"
                           data-playing={playActive ? "" : undefined}
                        />
                        <IconButton command="previous" icon={faBackwardStep} label="Previous cut" />
                        <IconButton command="next" icon={faForwardStep} label="Next cut" />
                     </div>
                     <FullscreenTime clock={clock} duration={source.duration} />
                     <div className="fullscreen-group">
                        <SpeedPicker speed={speed} onChange={onSpeed} />
                        {audioTracks.length > 1 && <AudioPicker tracks={audioTracks} selected={audioIndices} onSelect={onAudio} />}
                        <VolumeControl volume={volume} muted={muted} onChange={onVolume} />
                        <IconButton icon={faCompress} label="Exit fullscreen" shortcut="Esc" onClick={() => onSetFullscreen(false)} />
                     </div>
                  </div>
               </div>
            </div>
         )}
      </div>
   );
}
/** Mounts the player's canvas, which outlives this component so a reload keeps its picture. */
function PlayerSurface({ video, ready, label }: { video: VideoPlayer; ready: boolean; label: string }) {
   const host = useRef<HTMLDivElement>(null);
   useLayoutEffect(() => {
      const canvas = video.canvas;
      canvas.setAttribute("role", "img");
      host.current!.append(canvas);
      return () => canvas.remove();
   }, [video]);
   useLayoutEffect(() => {
      video.canvas.className = `player-surface${ready ? " frame-ready" : ""}`;
      video.canvas.setAttribute("aria-label", label);
   }, [video, ready, label]);
   return <div ref={host} className="player-surface-host" />;
}
function FullscreenTime({ clock, duration }: { clock: PlaybackClock; duration: number }) {
   const time = useClock(clock);
   return (
      <span className="fullscreen-time">
         <time>{formatTime(time)}</time>
         <span>/</span>
         <time>{formatTime(duration)}</time>
      </span>
   );
}
function FullscreenProgress({ clock, duration, clips, onSeek }: { clock: PlaybackClock; duration: number; clips: Clip[]; onSeek: (time: number) => void }) {
   const time = useClock(clock);
   const bar = useRef<HTMLDivElement>(null);
   const dragging = useRef(false);
   const seekTo = (clientX: number) => {
      const rect = bar.current!.getBoundingClientRect();
      onSeek(clamp((clientX - rect.left) / rect.width, 0, 1) * duration);
   };
   // One element list renders twice, in the track and in the played fill.
   const segments = useMemo(
      () =>
         clips.map((clip) => (
            <span
               key={clip.id}
               className="fullscreen-progress-segment"
               style={
                  {
                     left: `${(clip.start / duration) * 100}%`,
                     width: `${((clip.end - clip.start) / duration) * 100}%`,
                     "--clip-color": clipColor(clip.color),
                  } as CSSProperties
               }
            />
         )),
      [clips, duration]
   );
   const fraction = duration > 0 ? clamp(time / duration, 0, 1) : 0;
   return (
      <div
         ref={bar}
         className="fullscreen-progress"
         role="slider"
         aria-label="Seek"
         aria-valuemin={0}
         aria-valuemax={Math.round(duration * 100) / 100}
         aria-valuenow={Math.round(time * 100) / 100}
         aria-valuetext={formatTime(time)}
         tabIndex={0}
         onPointerDown={(event) => {
            if (event.button !== 0) return;
            dragging.current = true;
            event.currentTarget.setPointerCapture(event.pointerId);
            seekTo(event.clientX);
         }}
         onPointerMove={(event) => {
            if (dragging.current) seekTo(event.clientX);
         }}
         onPointerUp={(event) => {
            dragging.current = false;
            if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
         }}
         onPointerCancel={() => {
            dragging.current = false;
         }}
         onLostPointerCapture={() => {
            dragging.current = false;
         }}
         onKeyDown={(event) => {
            // Global shortcuts skip slider targets, so the bar carries its own steps.
            if (event.altKey || event.ctrlKey || event.metaKey) return;
            const step = event.shiftKey ? 5 : 1;
            if (event.key === "ArrowLeft") {
               event.preventDefault();
               event.stopPropagation();
               onSeek(clamp(clock.get() - step, 0, duration));
            } else if (event.key === "ArrowRight") {
               event.preventDefault();
               event.stopPropagation();
               onSeek(clamp(clock.get() + step, 0, duration));
            } else if (event.key === "Home" || event.key === "End") {
               event.preventDefault();
               onSeek(event.key === "Home" ? 0 : duration);
            }
         }}
      >
         <div className="fullscreen-progress-track">{segments}</div>
         <div className="fullscreen-progress-fill" style={{ clipPath: `inset(0 ${100 - fraction * 100}% 0 0)` }}>
            {segments}
         </div>
         <i className="fullscreen-progress-knob" style={{ left: `${fraction * 100}%` }} />
      </div>
   );
}
