import { useRef } from "react";
import type { ExportJob } from "../../../shared/types";
import { clipLimit } from "../../../shared/defaults";
import { primaryVideo } from "../../../shared/media";
import { adjacentBoundary, neighboringKeyframe, splitTargetAt } from "./navigation";
import { canZoom, frameLevelActive } from "./timelineView";
import { playbackSpeeds } from "../playback/speed";
import { nextKeptTime } from "../playback/ranges";
import { mergePair, mergeClips, addGap, canSplit, clipGaps, deleteClip, gapAt, invertClips, minClipLength, selectedClip, splitClip } from "./model";
import type { EditDocument } from "./model";
import { commandDefinitions, guardCommands, resolvedCommand } from "./commands";
import { changedRange, changeName } from "./describeChange";
import { clipTimesCsv, youtubeChapters } from "./clipTimes";
import type { Commands } from "./commands";
import type { EditorSession } from "./useEditorSession";
import type { EditorInteraction } from "./useEditorInteraction";
import { errorText } from "../lib/errors";
import { frameTime } from "../lib/frames";
import { clamp, formatTime } from "../../../shared/time";
import { holdMs, minimumSkip } from "../playback/feedback";

export type EditorPanel = "export" | "frame" | "scenes" | "settings" | "shortcuts" | "help" | "about" | "report" | "palette" | null;
const releasesUrl = "https://github.com/NoomStuff/AttaCut/releases";
interface EditorViewActions {
   openPanel: (panel: EditorPanel) => void;
   openSettings: (tab: "general" | "editing") => void;
   toggleFullscreen: () => void;
   showClip: (clip: { start: number; end: number }, zoom: boolean) => void;
   fit: () => void;
   zoom: (direction: -1 | 1) => void;
   confirmReset: () => void;
   openHelp: () => void;
   openPalette: () => void;
   checkForUpdates: () => void;
   crop: CropMode;
}
/** The rectangle being drawn on the video, which counts once it is applied. */
export interface CropMode {
   active: boolean;
   open: () => void;
   apply: () => void;
   cancel: () => void;
}

export function useEditorCommands({
   session,
   editing,
   view,
   keyframes,
   readingKeys,
   snapping,
   zoom,
   job,
   onError,
   onWarning,
   onInfo,
}: {
   session: EditorSession;
   editing: EditorInteraction;
   view: EditorViewActions;
   keyframes: number[];
   readingKeys: boolean;
   snapping: boolean;
   zoom: number;
   job: ExportJob | null;
   onError: (message: string) => void;
   onWarning: (message: string) => void;
   onInfo: (message: string) => void;
}) {
   const {
      source,
      sourceRef,
      editor,
      dispatch,
      preferences,
      setPreferences,
      ready,
      loading,
      savingProject,
      choose,
      saveProject,
      confirmProject,
      closeProject,
   } = session;
   const { muted, setMuted, setBoosted, playback, pause, video, clock, seeker, feedback, stepVolume } = session.player;
   const { clip, trimming, trimmingRef, remember, commit, seek, currentClip, deleteTarget, frameStep, animateTrim, setBoundary } = editing;
   const showError = onError;
   const togglePlay = () => {
      playback.previewEnd = null;
      if (playback.get().intent === "requested") {
         pause();
         return;
      }
      if (!video.paused) {
         pause();
         return;
      }
      const time = clock.get();
      // Request playback first. A seek made for playback skips the exact frame lookup that a paused seek waits on.
      playback.request(true);
      if (preferences.keptOnly && editor.document.clips.length) {
         const target = nextKeptTime(editor.document.clips, time) ?? editor.document.clips[0]!.start;
         if (target !== time) seeker.seek(target, true);
      } else if (source && time >= source.duration - 0.02) seeker.seek(0, true);
   };
   // A held key plays faster, so a press that would pause waits for the key to lift. A press that plays starts at once.
   const pressPlay = () => {
      const pauses = playback.get().intent !== "paused";
      const show = (playing: boolean) => feedback.show({ kind: "play", playing });
      if (!pauses) {
         togglePlay();
         show(true);
      }
      let holding = false;
      const timer = window.setTimeout(() => {
         holding = playback.get().intent !== "paused";
         setBoosted(holding);
      }, holdMs);
      return () => {
         window.clearTimeout(timer);
         if (holding) setBoosted(false);
         else if (pauses) {
            playback.previewEnd = null;
            pause();
            show(false);
         }
      };
   };
   // A bounds-only edit animates the clip to its new shape, including undo and redo. Structural
   // edits keep their own enter and exit cues, since gliding bounds would fight them.
   const sameClipIds = (a: EditDocument, b: EditDocument) =>
      a.clips.length === b.clips.length && a.clips.every((clip, index) => clip.id === b.clips[index]?.id);
   const showChange = (from: EditDocument, to: EditDocument) => {
      const range = changedRange(from.clips, to.clips);
      if (range) view.showClip(range, false);
   };
   const minimumClipLength = () => minClipLength(frameStep);
   const available = () => !!source && !loading && !trimmingRef.current;
   const warnClipLimit = () => onWarning(`This timeline has reached ${clipLimit.toLocaleString()} clips. Merge or delete a clip before adding another.`);
   const frameSequence = useRef(0);
   const stepFrame = (direction: -1 | 1) => {
      pause();
      playback.previewEnd = null;
      const sequence = ++frameSequence.current;
      const current = source!;
      const id = current.id;
      const from = clock.currentFrame(video, seeker.pending);
      void frameTime(current, from, direction)
         .then((target) => {
            if (sequence === frameSequence.current && sourceRef.current?.id === id) seek(target, false, true, "start", target + frameStep / 2);
         })
         .catch((value: unknown) => {
            if (sourceRef.current?.id === id) showError(errorText(value));
         });
   };
   const copy = (text: string, notice: string, warn = false) => {
      void window.desktop.writeClipboard(text).then(
         () => (warn ? onWarning : onInfo)(notice),
         (value: unknown) => showError(errorText(value))
      );
   };
   // Show how far the playhead actually moved, so a skip at 0:00 shows nothing. The clock already holds any pending seek target.
   const skip = (seconds: number) => {
      const from = clock.get();
      const moved = clamp(from + seconds, 0, source!.duration) - from;
      seek(from + seconds, false, true);
      if (Math.abs(moved) >= minimumSkip) feedback.show({ kind: "skip", seconds: moved });
   };
   const joinAtPlayhead = () => mergePair(editor.document, clock.get(), frameStep, frameStep / 2);
   const navigate = (resolveTime: () => number | null) =>
      resolvedCommand(() => {
         if (!available()) return;
         const target = resolveTime();
         if (target !== null) return () => seek(target, false, true);
      });
   const trimCommand = (side: "start" | "end") =>
      resolvedCommand(() => {
         if (!available()) return;
         const target = currentClip();
         const time = clock.get();
         if (target && time > target.start && time < target.end) return () => setBoundary(side, time, target);
      });
   /** From a gap, moves the nearest edge of a neighboring clip to the playhead. */
   const extendCommand = (side: "start" | "end") =>
      resolvedCommand(() => {
         if (!available() || currentClip()) return;
         const time = clock.get();
         const { clips } = editor.document;
         const target = side === "end" ? clips.findLast((item) => item.end < time) : clips.find((item) => item.start > time);
         if (target) return () => setBoundary(side, time, target);
      });
   const commands: Commands = guardCommands({
      speedDown: {
         enabled: () => available() && session.player.speed > playbackSpeeds[0],
         run: () => session.player.setSpeed(playbackSpeeds[Math.max(0, playbackSpeeds.indexOf(session.player.speed) - 1)]!),
      },
      speedUp: {
         enabled: () => available() && session.player.speed < playbackSpeeds[playbackSpeeds.length - 1]!,
         run: () => session.player.setSpeed(playbackSpeeds[Math.min(playbackSpeeds.length - 1, playbackSpeeds.indexOf(session.player.speed) + 1)]!),
      },
      speedReset: { enabled: available, run: () => session.player.setSpeed(1) },
      frameBack: { enabled: available, run: () => stepFrame(-1) },
      frameForward: { enabled: available, run: () => stepFrame(1) },
      mute: {
         enabled: available,
         checked: () => muted || preferences.volume === 0,
         run: () => {
            setMuted(!muted && preferences.volume > 0);
            if (preferences.volume === 0) setPreferences({ ...preferences, volume: 0.7 });
         },
      },
      volumeUp: { enabled: available, run: () => stepVolume(1) },
      volumeDown: { enabled: available, run: () => stepVolume(-1) },
      snap: {
         enabled: () => available() && (preferences.snapping || !readingKeys),
         checked: () => preferences.snapping,
         run: () => setPreferences((current) => ({ ...current, snapping: !current.snapping })),
      },
      merge: resolvedCommand(() => {
         if (!available()) return;
         const index = joinAtPlayhead();
         if (index < 0) return;
         return () => {
            const boundary = editor.document.clips[index]!.end;
            commit(mergeClips(editor.document, index));
            seek(boundary, true);
         };
      }),
      toggleClip: {
         ...resolvedCommand(() => {
            const action = currentClip() ? commands.delete : commands.add;
            return action.resolve?.();
         }),
         feedback: () => (currentClip() ? "delete" : "add"),
      },
      open: {
         enabled: () => ready && !savingProject,
         run: () => {
            void choose();
         },
      },
      previousFile: { enabled: () => ready && !savingProject && !trimmingRef.current && !!session.folder?.previous, run: () => session.stepFile(-1) },
      nextFile: { enabled: () => ready && !savingProject && !trimmingRef.current && !!session.folder?.next, run: () => session.stepFile(1) },
      saveProject: {
         enabled: () => !!source && !loading && !savingProject && !trimming,
         run: () => {
            view.crop.apply();
            void saveProject();
         },
      },
      saveProjectAs: {
         enabled: () => !!source && !loading && !savingProject && !trimming,
         run: () => {
            view.crop.apply();
            void saveProject(true);
         },
      },
      export: {
         enabled: () => available() && !!editor.document.clips.length && !job?.running,
         run: () => {
            pause();
            view.crop.apply();
            view.openPanel("export");
         },
      },
      play: { enabled: available, label: () => (playback.get().intent === "paused" ? "Play" : "Pause"), run: togglePlay, press: pressPlay },
      // Fullscreen stays usable while a handle is held. Only a load disables it.
      fullscreen: {
         enabled: () => !!source && !loading,
         run: () => {
            view.crop.apply();
            view.toggleFullscreen();
         },
      },
      crop: {
         enabled: () => available() && !!primaryVideo(source!),
         run: () => {
            if (view.crop.active) return view.crop.apply();
            pause();
            view.crop.open();
         },
      },
      frame: {
         enabled: available,
         run: () => {
            pause();
            view.crop.apply();
            view.openPanel("frame");
         },
      },
      copyFrame: {
         enabled: available,
         run: () => {
            pause();
            view.crop.apply();
            const { crop } = session.store.get().document;
            void seeker
               .captureTime()
               .then((time) => window.desktop.copyFrame(source!.id, time, crop).then(() => onInfo(`Copied the frame at ${formatTime(time)}.`)))
               .catch((value: unknown) => showError(errorText(value)));
         },
      },
      preview: {
         enabled: () => available() && !!clip,
         run: () => {
            if (!clip) return;
            // Scroll the clip into view first, or the preview looks like nothing happened.
            view.showClip(clip, false);
            seeker.seek(clip.start, true);
            playback.previewEnd = clip.end;
            playback.request(true);
         },
      },
      back: { enabled: available, run: () => skip(-1) },
      forward: { enabled: available, run: () => skip(1) },
      backFast: { enabled: available, run: () => skip(-5) },
      forwardFast: { enabled: available, run: () => skip(5) },
      previousKeyframe: navigate(() => neighboringKeyframe(clock.get(), -1, keyframes)),
      nextKeyframe: navigate(() => neighboringKeyframe(clock.get(), 1, keyframes)),
      previous: navigate(() => adjacentBoundary(editor.document.clips, clock.get(), -1)),
      next: navigate(() => adjacentBoundary(editor.document.clips, clock.get(), 1)),
      split: resolvedCommand(() => {
         if (!available()) return;
         // At frame-level zoom the frame grid replaces keyframe snapping, so a missing keyframe index does not block the split.
         const frameLevel = frameLevelActive((source!.duration * 100) / zoom, frameStep);
         if (snapping && readingKeys && !frameLevel) return;
         const target = currentClip();
         if (!target) return;
         if (editor.document.clips.length >= clipLimit) return warnClipLimit;
         const current = clock.get();
         const time = splitTargetAt(editor.document, target.id, current, { snapping: snapping && !frameLevel, keyframes });
         const minimum = minimumClipLength();
         if (!canSplit(editor.document, target.id, current, minimum) || !canSplit(editor.document, target.id, time, minimum)) return;
         return () => {
            const next = splitClip(editor.document, target.id, time, minimum);
            commit(next);
            seeker.seek(time, preferences.keepPlaying);
         };
      }),
      autoDetectCuts: {
         enabled: () => available() && editor.document.clips.length > 0,
         run: () => {
            pause();
            view.openPanel("scenes");
         },
      },
      copyChapters: {
         enabled: () => available() && editor.document.clips.length > 0,
         label: () =>
            youtubeChapters(editor.document.clips, source?.duration ?? 0).combined
               ? "Copy clip times as YouTube chapters (combined export)"
               : commandDefinitions.copyChapters.label,
         run: () => {
            const chapters = youtubeChapters(editor.document.clips, source!.duration);
            const count = editor.document.clips.length;
            const copied = `Copied ${count} ${count === 1 ? "chapter" : "chapters"}${chapters.combined ? " timed for the combined export" : ""}.`;
            copy(chapters.text, chapters.usable ? copied : `${copied} YouTube needs at least 3, each 10 seconds or longer.`, !chapters.usable);
         },
      },
      copyCsv: {
         enabled: () => available() && editor.document.clips.length > 0,
         run: () => {
            const count = editor.document.clips.length;
            copy(clipTimesCsv(editor.document.clips), `Copied ${count} clip ${count === 1 ? "time" : "times"} as CSV.`);
         },
      },
      setStart: trimCommand("start"),
      setEnd: trimCommand("end"),
      extendPrevious: extendCommand("end"),
      extendNext: extendCommand("start"),
      delete: resolvedCommand(() => {
         if (!available()) return;
         const target = deleteTarget();
         if (!target) return;
         return () => {
            commit(deleteClip(editor.document, target.id));
            remember(target);
         };
      }),
      add: resolvedCommand(() => {
         if (!available()) return;
         const time = clock.get();
         const gap = gapAt(editor.document, time, source!.duration);
         // Container rounding can leave a gap a hair under one frame. The resolver aligns the new clip to the grid, so half a frame of slack is safe.
         if (!gap || gap.end - gap.start < minimumClipLength() / 2) return;
         if (editor.document.clips.length >= clipLimit) return warnClipLimit;
         return () => commit(addGap(editor.document, time, source!.duration));
      }),
      invert: resolvedCommand(() => {
         if (!available()) return;
         const minimum = minimumClipLength() / 2;
         const gaps = clipGaps(editor.document.clips, source!.duration, minimum);
         if (!gaps.length) return;
         if (gaps.length > clipLimit) return warnClipLimit;
         return () => commit(invertClips(editor.document, source!.duration, minimum));
      }),
      undo: {
         enabled: () => available() && !!editor.past.length,
         label: () => (editor.past.length ? `Undo ${changeName(editor.past.at(-1)!, editor.document)}` : commandDefinitions.undo.label),
         run: () => {
            view.crop.cancel();
            const previous = editor.past.at(-1)!;
            if (sameClipIds(editor.document, previous)) animateTrim();
            remember(selectedClip(previous));
            showChange(editor.document, previous);
            dispatch({ type: "undo" });
         },
      },
      redo: {
         enabled: () => available() && !!editor.future.length,
         label: () => (editor.future.length ? `Redo ${changeName(editor.document, editor.future[0]!)}` : commandDefinitions.redo.label),
         run: () => {
            view.crop.cancel();
            const next = editor.future[0]!;
            if (sameClipIds(editor.document, next)) animateTrim();
            remember(selectedClip(editor.future[0]!));
            showChange(editor.document, next);
            dispatch({ type: "redo" });
         },
      },
      fit: { enabled: available, run: view.fit },
      zoomIn: { enabled: () => available() && canZoom((source!.duration * 100) / zoom, source!.duration, 1), run: () => view.zoom(1) },
      zoomOut: { enabled: () => available() && canZoom((source!.duration * 100) / zoom, source!.duration, -1), run: () => view.zoom(-1) },
      focusClip: {
         enabled: () => available() && !!clip,
         run: () => {
            if (!clip) return;
            view.showClip(clip, true);
         },
      },
      options: { enabled: () => ready, run: () => view.openSettings("general") },
      settings: { enabled: () => ready, run: () => view.openSettings("editing") },
      shortcuts: { enabled: () => ready, run: () => view.openPanel("shortcuts") },
      palette: { enabled: () => ready, run: view.openPalette },
      reveal: {
         enabled: () => !!source && !loading,
         label: () => (session.platform === "win32" ? "Show in Explorer" : session.platform === "darwin" ? "Show in Finder" : commandDefinitions.reveal.label),
         run: () => {
            void window.desktop.revealSource().catch((value: unknown) => showError(errorText(value)));
         },
      },
      closeProject: {
         label: () => (session.project ? commandDefinitions.closeProject.label : "Close video"),
         enabled: () => (!!source || loading) && !savingProject,
         run: () => {
            void confirmProject().then((proceed) => {
               if (proceed) closeProject();
            });
         },
      },
      quit: { enabled: () => true, run: () => window.desktop.windowAction("close") },
      releases: {
         enabled: () => ready,
         run: () => {
            void window.desktop.openExternal(releasesUrl).catch((value) => showError(errorText(value)));
         },
      },
      reportBug: {
         enabled: () => true,
         run: () => view.openPanel("report"),
      },
      exportLogs: {
         enabled: () => true,
         run: () => {
            void window.desktop.exportLogs().then(
               (path) => {
                  if (path) onInfo("Logs exported.");
               },
               (value: unknown) => showError(errorText(value))
            );
         },
      },
      reset: { enabled: () => ready, run: view.confirmReset },
      help: {
         enabled: () => ready,
         run: () => {
            view.openHelp();
         },
      },
      about: { enabled: () => ready, run: () => view.openPanel("about") },
      updates: { enabled: () => ready, run: view.checkForUpdates },
   });
   return { commands, togglePlay };
}
