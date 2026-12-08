import { audioStreams } from "../../../shared/media";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import { flushSync } from "react-dom";
import type { MediaSource, ExportJob, Preferences, SavedSession, SessionView, SourceFileStatus } from "../../../shared/types";
import { clamp } from "../../../shared/time";
import type { FolderNeighbors } from "../../../shared/media";
import type { Clip } from "../../../shared/editing";
import { defaultPreferences } from "../../../shared/defaults";
import { encodeSession } from "../../../shared/session-codec";
import { isProjectPath, projectHasChanges, discardProjectChanges } from "../../../shared/project";
import { editorReducer, emptyEditor, newDocument } from "./model";
import { sessionFor } from "./session";
import { usePersistence } from "./persistence";
import { useDesktopLifecycle } from "../lib/desktopLifecycle";
import { errorText } from "../lib/errors";
import { usePlayback } from "../playback/usePlayback";
import { resolveAudioSelection } from "../playback/audioSelection";
import { nativeAudioCodecs, needsConvertedVideo } from "../playback/codecs";
import { captureFrame } from "../lib/stageStep";
import type { StageStep } from "../lib/stageStep";

export interface OpeningEditor {
   path: string;
   name: string;
   poster: string | null;
   duration: number | null;
   /** Null while a project's cuts are still being read. */
   cuts: "whole" | { clips: Clip[]; selectedId: string | null } | null;
}

export type EditorNotice = { text: string; tone: "error" | "warning" | "info"; action?: { label: string; run: () => void } };

export interface OpenOptions {
   /** The cuts to restore. Without them, a video restores the cuts its recent entry kept. */
   saved?: SavedSession | undefined;
   playbackAudio?: Preferences["playbackAudio"];
   confirm?: boolean;
   autoPlay?: boolean;
   reloading?: boolean;
   /** Set when stepping through a folder: the stage slides that way, and the file stays out of recent files. */
   step?: -1 | 1;
}

const posterWaitMs = 120;

export function useEditorSession({
   setError,
   showError,
   onJob,
   onWorkspaceReset,
   onDocumentReset,
   onSourceOpened,
}: {
   setError: Dispatch<SetStateAction<EditorNotice | null>>;
   showError: (message: string | null) => void;
   onJob: (job: ExportJob) => void;
   onWorkspaceReset: (reason: "open" | "close") => void;
   onDocumentReset: () => void;
   onSourceOpened: () => void;
}) {
   const [source, setSource] = useState<MediaSource | null>(null);
   const [editor, dispatch] = useReducer(editorReducer, emptyEditor);
   const [preferences, setPreferences] = useState(defaultPreferences);
   const [ready, setReady] = useState(false);
   const [platform, setPlatform] = useState("win32");
   const [version, setVersion] = useState("");
   const [loading, setLoading] = useState(false);
   const [opening, setOpening] = useState<OpeningEditor | null>(null);
   const [step, setStep] = useState<StageStep | null>(null);
   const [neighbors, setNeighbors] = useState<{ path: string; value: FolderNeighbors } | null>(null);
   const [poster, setPoster] = useState<{ path: string; url: string } | null>(null);
   /** The file stepping starts from: the one opening or open, or a step that failed to open. */
   const [visiting, setVisitingState] = useState<string | null>(null);
   const visitingRef = useRef<string | null>(null);
   const setVisiting = (path: string | null) => {
      visitingRef.current = path;
      setVisitingState(path);
   };
   const loadingRef = useRef(false);
   const [restore, setRestore] = useState<SavedSession | null>(null);
   const [project, setProject] = useState<SavedSession["project"]>();
   const projectRef = useRef(project);
   projectRef.current = project;
   const [savingProject, setSavingProject] = useState(false);
   const savingRef = useRef(false);
   const pendingProjectSave = useRef<Promise<boolean> | null>(null);
   const projectSession = sessionFor(source, editor, null, project);
   const projectDirty = projectSession ? projectHasChanges(projectSession) : false;
   const projectName = project?.path.replaceAll("\\", "/").split("/").at(-1);
   useEffect(() => {
      const name = projectName ?? source?.name;
      void window.desktop.setWindowTitle(name ? `${projectDirty ? "* " : ""}${name} - AttaCut` : "AttaCut").catch(() => {});
   }, [source, projectName, projectDirty]);
   const player = usePlayback({ source, preferences, setPreferences, setError: showError });
   const { setPlaying, playback, setAudioIndices, videoRef, clock, seeker, scrubber, preparePreview } = player;
   const openSequence = useRef(0);
   const replacingSourceId = useRef<string | null>(null);
   const sourceRef = useRef(source);
   sourceRef.current = source;
   const documentRef = useRef(editor.document);
   documentRef.current = editor.document;
   const editorRef = useRef(editor);
   editorRef.current = editor;
   const [, setRelocations] = useState(0);
   const fileNotice = useRef<EditorNotice | null>(null);
   // Banner actions outlive the render that created them, so they call the latest handlers.
   const fileActions = useRef<{ locate: () => Promise<boolean>; reload: () => Promise<void> } | null>(null);
   // Saves now as well as in usePersistence's debounced effect, so the outgoing session is on disk before another loads.
   const saveCurrent = async (view = currentView()) => {
      const snapshot = sessionFor(source, editor, null, projectRef.current, view);
      if (snapshot) await window.desktop.saveSession(encodeSession(snapshot));
   };
   const timelineView = useRef<{ start: number; length: number } | null>(null);
   const reportView = useCallback((view: { start: number; length: number }) => {
      timelineView.current = view;
   }, []);
   const [openedView, setOpenedView] = useState<{ start: number; length: number } | undefined>(undefined);
   const currentView = (): SessionView | undefined => (sourceRef.current ? { time: clock.get(), ...timelineView.current } : undefined);
   /** Saves the frame at the playhead as the still the video reopens with. */
   const keepStill = (view: SessionView | undefined) => {
      const current = sourceRef.current;
      if (current && view && view.time >= 0.001) void window.desktop.keepStill(current.id, view.time).catch(() => undefined);
   };
   const saveProjectSnapshot = async (saveAs = false): Promise<boolean> => {
      const snapshot = sessionFor(source, editor, null, project, currentView());
      if (!snapshot || savingRef.current) return false;
      savingRef.current = true;
      setSavingProject(true);
      try {
         const saved = await window.desktop.saveProject(encodeSession(snapshot), saveAs);
         if (!saved) return false;
         if (sourceRef.current?.id === source?.id) {
            await window.desktop.saveSession(encodeSession(saved));
            flushSync(() => {
               setProject(saved.project);
               setSavingProject(false);
            });
         }
         return true;
      } catch (value) {
         showError(errorText(value));
         return false;
      } finally {
         savingRef.current = false;
         setSavingProject(false);
      }
   };
   const saveProject = (saveAs = false): Promise<boolean> => {
      if (pendingProjectSave.current) return Promise.resolve(false);
      const saving = saveProjectSnapshot(saveAs);
      pendingProjectSave.current = saving;
      void saving.finally(() => {
         pendingProjectSave.current = null;
      });
      return saving;
   };
   const confirmProject = async (): Promise<boolean> => {
      if (savingRef.current) return false;
      const snapshot = sessionFor(source, editor, null, project);
      if (!snapshot || !projectHasChanges(snapshot)) return true;
      try {
         const decision = await window.desktop.confirmProject(encodeSession(snapshot));
         return decision === "save" ? saveProject() : decision === "discard";
      } catch (value) {
         showError(errorText(value));
         return false;
      }
   };
   const openPath = async (path: string, options: OpenOptions = {}) => {
      const { playbackAudio = preferences.playbackAudio, confirm = true, reloading = false, step: direction } = options;
      let saved = options.saved;
      const autoPlay = options.autoPlay ?? (!saved && preferences.autoPlay);
      if (confirm && !(await confirmProject())) {
         // A step the person called off leaves the folder position where the open video is.
         if (direction) setVisiting(sourceRef.current?.path ?? null);
         return;
      }
      // Opening a source leaves text editing so playback shortcuts work immediately.
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      const sequence = ++openSequence.current;
      const name = path.replaceAll("\\", "/").split("/").at(-1) ?? path;
      const project = !saved && isProjectPath(path);
      // The frame the stage pushes out: the loading stand-in if a step is already opening, else the player's frame or its still.
      const outgoing = direction
         ? loadingRef.current
            ? captureFrame(document.querySelector<HTMLImageElement>(".loading-overlay [data-stage-poster]"))
            : (captureFrame(videoRef.current) ?? captureFrame(document.querySelector<HTMLImageElement>(".player-stage [data-stage-poster]")))
         : null;
      // Save the outgoing video first, so reopening the same file sees its latest edit.
      const leavingView = currentView();
      keepStill(leavingView);
      const leaving = saveCurrent(leavingView);
      leaving.catch(() => undefined);
      if (!saved && !project) {
         const kept = await window.desktop.recentSession(path).catch(() => null);
         if (sequence !== openSequence.current) return;
         if (kept) saved = kept;
      }
      // Wait briefly for a stored still so an empty stage doesn't flash first.
      const stored = project ? null : await stillFor(path, saved?.view?.time ?? 0);
      if (sequence !== openSequence.current) return;
      playback.invalidate();
      setOpening({
         path,
         name,
         poster: stored,
         duration: saved?.duration ?? null,
         cuts: saved ? { clips: saved.clips, selectedId: saved.selectedId } : project ? null : "whole",
      });
      setStep(direction ? { id: sequence, direction, started: performance.now(), frame: outgoing } : null);
      setVisiting(path);
      // A project file reads faster than its video probes, so its cuts show while the probe runs.
      if (project)
         void window.desktop.peekProject(path).then(
            (outline) => {
               if (sequence !== openSequence.current) return;
               setOpening((current) => current && { ...current, duration: outline.duration, cuts: { clips: outline.clips, selectedId: outline.selectedId } });
            },
            () => undefined
         );
      else listNeighbors(path, false);
      setLoading(true);
      loadingRef.current = true;
      setError(null);
      onWorkspaceReset("open");
      scrubber.stop();
      try {
         const opened = isProjectPath(path) ? null : window.desktop.openSource(path, !direction && !reloading);
         opened?.catch(() => undefined);
         await leaving;
         if (sequence !== openSequence.current) return;
         const loaded = isProjectPath(path) ? await window.desktop.openProject(path) : null;
         if (isProjectPath(path) && !loaded) return;
         const media = loaded?.source ?? (await opened!);
         saved = loaded?.session ?? saved;
         if (sequence !== openSequence.current) return;
         const validSaved =
            saved && (reloading || (saved.size === media.size && saved.modified === media.modified)) && saved.clips.every((item) => item.end <= media.duration)
               ? saved
               : undefined;
         if (saved && !validSaved) setError({ text: "The original file was changed. Your timeline was reset.", tone: "warning" });
         videoRef.current?.pause();
         scrubber.reset();
         player.setSpeed(1);
         const view = validSaved?.view;
         const openedAt = view ? clamp(view.time, 0, media.duration) : 0;
         timelineView.current = null;
         setOpenedView(view?.start !== undefined && view.length !== undefined ? { start: view.start, length: view.length } : undefined);
         setSource(media);
         setPoster(stored ? { path: media.path, url: stored } : null);
         setProject(validSaved?.project);
         sourceRef.current = media;
         seeker.configure((time, direction) => {
            const clips = documentRef.current.clips;
            const ending = clips.some((clip) => Math.abs(clip.end - time) < 0.0001);
            const starting = clips.some((clip) => Math.abs(clip.start - time) < 0.0001);
            return window.desktop.frameTime(media.id, time, direction ?? (ending && !starting ? -1 : 0));
         });
         playback.source(media);
         // Chromium stalls on some sources instead of failing, and a late error would race the converted preview below, so skip the native attempt.
         const converted = needsConvertedVideo(media);
         if (converted) playback.suspend();
         onDocumentReset();
         clock.set(openedAt);
         setPlaying(false);
         if (autoPlay) playback.request(false);
         const sourceAudio = audioStreams(media);
         const selectedAudio = resolveAudioSelection(sourceAudio, playbackAudio);
         const firstAudio = sourceAudio.find((stream) => selectedAudio.includes(stream.index));
         // Chromium may silently omit an unsupported audio track while playing video.
         const needsAudioPreview = selectedAudio.length > 1 || (!!firstAudio && !nativeAudioCodecs.has(firstAudio.codec));
         setAudioIndices(selectedAudio);
         // These recordings take their waveform from the prepared preview, which is compact and indexed, not a slow scan of the source.
         if (converted) void preparePreview(media, selectedAudio, true);
         else if (needsAudioPreview) void preparePreview(media, selectedAudio);
         dispatch({
            type: "load",
            document: validSaved ? { clips: validSaved.clips, selectedId: validSaved.selectedId } : newDocument(media.duration),
            past: validSaved ? validSaved.past : [],
            future: validSaved ? validSaved.future : [],
         });
         onSourceOpened();
         setRestore(null);
         setVisiting(media.path);
         listNeighbors(media.path, true);
         // Make the still in the background for the next visit, which also covers a slow first frame.
         if (!stored)
            void window.desktop.thumbnail(media.path).then(
               (url) => {
                  if (url && openedAt === 0 && sourceRef.current === media) setPoster({ path: media.path, url });
               },
               () => undefined
            );
      } catch (value) {
         if (sequence === openSequence.current) {
            const message = errorText(value);
            const name = path.replaceAll("\\", "/").split("/").at(-1);
            // Known failures get a plain message with the file name, not raw stat, errno or ffprobe text.
            if (/no such file or directory/i.test(message)) {
               setError({ text: `"${name}" was moved or changed and can't be found.`, tone: "warning" });
            } else if (/still image/i.test(message)) {
               setError({ text: `"${name}" is a still image. AttaCut trims videos, so still images can't be opened.`, tone: "warning" });
            } else if (/invalid data found when processing input|moov atom not found|does not contain a video track|no usable video duration/i.test(message)) {
               setError({
                  text: `"${name}" doesn't look like a working video. It may be damaged, incomplete, or in a format AttaCut can't read.`,
                  tone: "warning",
               });
            } else showError(message);
            if (saved && !direction) setRestore(saved);
            // A failed step keeps its place in the folder, so the next step skips the broken file. Other failures return to the open video.
            if (!direction) {
               setVisiting(sourceRef.current?.path ?? null);
               if (sourceRef.current) listNeighbors(sourceRef.current.path, false);
            }
         }
      } finally {
         if (sequence === openSequence.current) {
            setLoading(false);
            loadingRef.current = false;
         }
      }
   };
   /** Null when no still arrives within posterWaitMs. */
   const stillFor = async (path: string, time: number): Promise<string | null> => {
      let timer = 0;
      const url = await Promise.race([
         window.desktop.thumbnail(path, time).catch(() => null),
         new Promise<null>((resolve) => {
            timer = window.setTimeout(() => resolve(null), posterWaitMs);
         }),
      ]);
      window.clearTimeout(timer);
      if (!url) return null;
      // Decode first, so the still never paints half-loaded during the push.
      const image = new Image();
      image.src = url;
      await image.decode().catch(() => undefined);
      return url;
   };
   const neighborSequence = useRef(0);
   const listNeighbors = (path: string, warm: boolean) => {
      const sequence = ++neighborSequence.current;
      void window.desktop.folderNeighbors(path, warm).then(
         (value) => {
            if (sequence !== neighborSequence.current) return;
            neighborsRef.current = { path, value };
            setNeighbors(neighborsRef.current);
         },
         () => {
            if (sequence !== neighborSequence.current) return;
            neighborsRef.current = null;
            setNeighbors(null);
         }
      );
   };
   const neighborsRef = useRef(neighbors);
   const steps = useRef(Promise.resolve());
   /** Steps to the previous or next video. Presses queue, so two quick presses move two files. */
   const stepFile = (direction: -1 | 1) => {
      steps.current = steps.current.then(async () => {
         const from = visitingRef.current;
         if (!from) return;
         const listed = neighborsRef.current?.path === from ? neighborsRef.current.value : await window.desktop.folderNeighbors(from, false).catch(() => null);
         const target = direction < 0 ? listed?.previous : listed?.next;
         if (!target || visitingRef.current !== from) return;
         visitingRef.current = target.path;
         // Keep playing into the next video when playback was already running or auto-play is on.
         void openPath(target.path, { step: direction, autoPlay: preferences.autoPlay || playback.get().intent !== "paused" });
      });
   };
   // Keep the last neighbors until the new file's are listed, so the arrows don't blink out on each step.
   const folder = visiting ? (neighbors?.value ?? null) : null;
   const choose = async (saved?: SavedSession) => {
      try {
         const path = await window.desktop.chooseSource();
         if (path) await openPath(path, { saved });
      } catch (value) {
         showError(errorText(value));
      }
   };
   // Closing clears the workspace only. The saved session stays on disk for the next launch.
   const closeProject = (keepRecovery = true) => {
      // Invalidate any in-flight open so it cannot repopulate the workspace after the close.
      openSequence.current++;
      playback.invalidate();
      onWorkspaceReset("close");
      setError(null);
      const view = currentView();
      keepStill(view);
      const snapshot = sessionFor(source, editor, restore, projectRef.current, view);
      setRestore(keepRecovery && preferences.resume && snapshot ? discardProjectChanges(snapshot) : null);
      setProject(undefined);
      void window.desktop.closeSource().catch((value) => showError(errorText(value)));
      setLoading(false);
      loadingRef.current = false;
      setStep(null);
      setPoster(null);
      setVisiting(null);
      neighborsRef.current = null;
      setNeighbors(null);
      neighborSequence.current++;
      videoRef.current?.pause();
      scrubber.stop();
      scrubber.reset();
      setSource(null);
      sourceRef.current = null;
      onDocumentReset();
      clock.set(0);
      setPlaying(false);
      dispatch({ type: "load", document: { clips: [], selectedId: null } });
   };
   // Reset first. A failed reset must not leave the workspace already cleared.
   const factoryReset = async () => {
      try {
         await window.desktop.factoryReset();
      } catch (value) {
         showError(errorText(value));
         return;
      }
      closeProject(false);
      setPreferences(defaultPreferences);
   };
   useDesktopLifecycle({
      onBootstrap: async (data, signal) => {
         setPreferences(data.preferences);
         setPlatform(data.platform);
         setVersion(data.version);
         setRestore(data.preferences.resume ? data.session : null);
         setReady(true);
         if (data.initialFile)
            await openPath(data.initialFile, { playbackAudio: data.preferences.playbackAudio, confirm: false, autoPlay: data.preferences.autoPlay });
         else if (data.preferences.resume && data.session)
            await openPath(data.session.path, { saved: data.session, playbackAudio: data.preferences.playbackAudio, confirm: false, autoPlay: false });
         if (!signal.aborted && data.warning) {
            const warning = data.warning;
            setError((current) => current ?? { text: warning, tone: "error" });
         }
      },
      onError: (value) => {
         setReady(true);
         showError(errorText(value));
      },
      onJob: (updated) => {
         onJob(updated);
         if (!updated.running && updated.items.some((item) => item.status === "completed"))
            setPreferences((current) => ({ ...current, outputDirectory: updated.directory }));
         if (updated.running || !updated.replacesSource || updated.sourceId !== replacingSourceId.current) return;
         replacingSourceId.current = null;
         const current = sourceRef.current;
         if (!current || current.id !== updated.sourceId) return;
         if (updated.items.some((item) => item.status === "completed" && item.outputPath === current.path)) void openPath(current.path, { confirm: false });
         else playback.source(current);
      },
      onOpenFile: (path) => {
         void openPath(path);
      },
      onRecovered: (items) => {
         const bin = platform === "win32" ? "Recycle Bin" : "Trash";
         const first = items[0]!;
         setError({
            tone: "info",
            text:
               items.length === 1
                  ? `AttaCut closed while saving "${first.name}". The export is in place now, and the file it replaced is in the ${bin}.`
                  : `AttaCut closed while saving ${items.length} exports. They're in place now, and the files they replaced are in the ${bin}.`,
            action: { label: "Show in folder", run: () => void window.desktop.revealOutput(first.path).catch((value: unknown) => showError(errorText(value))) },
         });
      },
      onSourceFile: (status) => {
         // An export replacing the source reopens it when it finishes.
         if (replacingSourceId.current === status.sourceId || sourceRef.current?.id !== status.sourceId) return;
         relocate(status);
         const name = `"${status.name}"`;
         if (status.state === "present") showFileNotice(null);
         else if (status.state === "missing")
            showFileNotice({
               tone: "warning",
               text: status.protected
                  ? `${name} was moved or deleted. You can keep editing and exporting while it stays open here.`
                  : `${name} was moved or deleted. Locate it to keep editing.`,
               action: { label: "Locate", run: () => void fileActions.current?.locate() },
            });
         else
            showFileNotice({
               tone: "warning",
               text: status.protected
                  ? `${name} changed on disk. You're still editing the version you opened.`
                  : `${name} changed on disk. Reload it to keep editing.`,
               action: { label: "Reload", run: () => void fileActions.current?.reload() },
            });
      },
   });
   /** A file notice clears when its file returns, but leaves a newer notice alone. */
   const showFileNotice = (notice: EditorNotice | null) => {
      const previous = fileNotice.current;
      fileNotice.current = notice;
      setError((current) => notice ?? (current === previous ? null : current));
   };
   const relocate = (status: SourceFileStatus) => {
      const current = sourceRef.current;
      if (!current || current.id !== status.sourceId || current.path === status.path) return;
      // Playback, waveforms and the export panel key on the source object. A rename must not restart them.
      Object.assign(current, { path: status.path, name: status.name, directory: status.directory });
      setRelocations((count) => count + 1);
      const snapshot = sessionFor(current, editorRef.current, null, projectRef.current, currentView());
      if (snapshot) void window.desktop.saveSession(encodeSession(snapshot)).catch(() => undefined);
   };
   const locateSource = async (): Promise<boolean> => {
      const current = sourceRef.current;
      if (!current) return false;
      try {
         const status = await window.desktop.locateSource(current.id);
         if (!status) return false;
         relocate(status);
         showFileNotice(null);
         return true;
      } catch (value) {
         showError(errorText(value));
         return false;
      }
   };
   const reloadSource = async () => {
      const current = sourceRef.current;
      if (!current) return;
      const snapshot = sessionFor(current, editorRef.current, null, projectRef.current, currentView());
      fileNotice.current = null;
      await openPath(current.path, { saved: snapshot ?? undefined, confirm: false, autoPlay: false, reloading: true });
   };
   fileActions.current = { locate: locateSource, reload: reloadSource };
   usePersistence({ source, editor, restore, project, view: currentView, pendingProjectSave, preferences, ready, setError: showError });
   const beforeSourceReplace = async () => {
      if (!source) return;
      replacingSourceId.current = source.id;
      playback.suspend();
      scrubber.stop();
      await Promise.all([window.desktop.cancelPreview(), window.desktop.cancelScrub()]);
      const video = videoRef.current;
      video?.pause();
      video?.removeAttribute("src");
      video?.load();
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
   };
   const sourceReplaceStartFailed = () => {
      replacingSourceId.current = null;
      if (source) playback.source(source);
   };
   return {
      source,
      sourceRef,
      locateSource,
      reloadSource,
      editor,
      documentRef,
      dispatch,
      preferences,
      setPreferences,
      ready,
      platform,
      version,
      restore,
      project,
      projectDirty,
      projectName,
      loading,
      opening,
      step,
      poster: poster && source && poster.path === source.path ? poster.url : null,
      folder,
      stepFile,
      openedView,
      reportView,
      savingProject,
      player,
      openPath,
      choose,
      saveProject,
      confirmProject,
      closeProject,
      factoryReset,
      beforeSourceReplace,
      sourceReplaceStartFailed,
   };
}
export type EditorSession = ReturnType<typeof useEditorSession>;
