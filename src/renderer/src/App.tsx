import { useEditorCommands } from "./editor/useEditorCommands";
import type { EditorPanel } from "./editor/useEditorCommands";
import { useEditorInteraction } from "./editor/useEditorInteraction";
import { useEditorSession } from "./editor/useEditorSession";
import { useNotices } from "./lib/notices";
import { useAppearance } from "./lib/appearance";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import type { Crop, ExportJob } from "../../shared/types";
import { fitCrop } from "../../shared/crop";
import { audioStreams, primaryVideo } from "../../shared/media";
import { minClipLength } from "./editor/model";
import { analysisAudioTrack, resolveAudioSelection } from "./playback/audioSelection";
import { CommandContext, useCommands } from "./editor/commands";
import { createDraftStore } from "./editor/draftStore";
import { Button, Modal } from "./components/Controls";
import { Player } from "./components/Player";
import { CropEditor } from "./components/CropEditor";
import { Timeline } from "./components/Timeline";
import { Transport } from "./components/Transport";
import { LoadingEditor } from "./components/LoadingEditor";
import { TopActions } from "./components/TopActions";
import { Titlebar } from "./components/Titlebar";
import { VideoMenu, type MenuPoint } from "./components/VideoMenu";
import { MenuBar } from "./components/MenuBar";
import { NoticeBanner } from "./components/NoticeBanner";
import { JobNotifications } from "./components/JobNotifications";
import { EmptyState } from "./components/EmptyState";
import { CommandPalette } from "./components/CommandPalette";
import type { ExportDraft } from "./export/useExport";
import type { HelpTab } from "./components/HelpPanel";
import { useSkimmer } from "./skim/useSkimmer";
import { prefetchModules } from "./lib/prefetch";
import { useKeyframes } from "./lib/keyframes";
import { useLastFrame } from "./lib/lastFrame";
import { useWaveform } from "./lib/waveform";
import { useTemporarySnapping } from "./lib/temporarySnapping";
import { useFullscreen } from "./lib/fullscreen";
import { useDockFade, useStepRunning } from "./lib/stageStep";
import { useUpdates } from "./lib/updates";
import { useIconHover, usePressFeedback } from "./lib/motion";
import { useRecentFiles } from "./lib/recent";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { faFolderOpen, faTriangleExclamation } from "@fortawesome/free-solid-svg-icons";

const loadFramePanel = () => import("./components/FramePanel").then((module) => ({ default: module.FramePanel }));
const FramePanel = lazy(loadFramePanel);
const loadExportPanel = () => import("./components/ExportPanel").then((module) => ({ default: module.ExportPanel }));
const ExportPanel = lazy(loadExportPanel);
const loadSettingsPanel = () => import("./components/SettingsPanel").then((module) => ({ default: module.SettingsPanel }));
const SettingsPanel = lazy(loadSettingsPanel);
const loadHelpPanel = () => import("./components/HelpPanel").then((module) => ({ default: module.HelpPanel }));
const HelpPanel = lazy(loadHelpPanel);
const loadAboutPanel = () => import("./components/AboutPanel").then((module) => ({ default: module.AboutPanel }));
const AboutPanel = lazy(loadAboutPanel);
const ReportBugPanel = lazy(() => import("./components/ReportBugPanel").then((module) => ({ default: module.ReportBugPanel })));
const DetectionPanel = lazy(() => import("./components/DetectionPanel").then((module) => ({ default: module.DetectionPanel })));

export default function App() {
   // The architecture test counts root commits. Clear each mark to bound the buffer.
   useEffect(() => {
      performance.mark("attacut:editor-commit");
      performance.clearMarks("attacut:editor-commit");
   });
   usePressFeedback();
   useIconHover();
   const [exportDraft, setExportDraft] = useState<ExportDraft | null>(null);
   const [panel, setPanel] = useState<EditorPanel>(null);
   /** A new palette for each opening, so one that is still fading out can't swallow the next. */
   const [paletteOpening, setPaletteOpening] = useState(0);
   const [helpTab, setHelpTab] = useState<HelpTab>("intro");
   const [exportHelp, setExportHelp] = useState(false);
   const [menu, setMenu] = useState<string | null>(null);
   const [videoMenuAt, setVideoMenuAt] = useState<MenuPoint | null>(null);
   const [confirmReset, setConfirmReset] = useState(false);
   const { notice, notices } = useNotices();
   const [job, setJob] = useState<ExportJob | null>(null);
   const [notifications, setNotifications] = useState<ExportJob[]>([]);
   const receiveJob = useCallback((updated: ExportJob, starting = false) => {
      // Progress can finish before startExport returns, so a finished job must not go back to running.
      setJob((current) => (starting && current?.id === updated.id && !current.running ? current : updated));
      setNotifications((current) => {
         const existing = current.find((item) => item.id === updated.id);
         if (starting && existing && !existing.running) return current;
         return existing ? current.map((item) => (item.id === updated.id ? updated : item)) : [updated, ...current];
      });
   }, []);
   const [fitToken, setFitToken] = useState(0);
   const [zoomRequest, setZoomRequest] = useState({ id: 0, direction: 0 });
   const [zoom, setZoom] = useState(100);
   const [viewRequest, setViewRequest] = useState({ id: 0, start: 0, end: 0, zoom: false });
   const [dragStore] = useState(createDraftStore);
   const [cropping, setCropping] = useState(false);
   const cropDraft = useRef<Crop | undefined>(undefined);
   const session = useEditorSession({
      notices,
      onJob: receiveJob,
      onWorkspaceReset: (reason) => {
         setMenu(null);
         setPanel(null);
         setExportHelp(false);
         setCropping(false);
         if (reason === "close") setFullscreen(false);
         dragStore.set(null);
      },
      onDocumentReset: () => remember(undefined),
      onSourceOpened: () => {
         setFitToken((value) => value + 1);
         setZoomRequest((value) => ({ id: value.id + 1, direction: 0 }));
      },
   });
   const {
      source,
      editor,
      preferences,
      setPreferences,
      ready,
      platform,
      version,
      project,
      projectDirty,
      projectName,
      loading,
      openPath,
      choose,
      factoryReset,
      beforeSourceReplace,
      sourceReplaceStartFailed,
   } = session;
   const {
      playing,
      setPlaying,
      muted,
      setMuted,
      playback,
      playbackState,
      playWhenReady,
      audioIndices,
      video,
      clock,
      seeker,
      scrubber,
      changeAudio,
      feedback,
      stepVolume,
   } = session.player;
   const fullscreen = useFullscreen(!!source);
   const dock = useRef<HTMLDivElement>(null);
   useDockFade(session.step, dock, !loading);
   // The loading view plays the whole push, so the pictures never change hands while the editor mounts.
   const pushing = useStepRunning(session.step) && !!session.opening?.poster;
   const { setFullscreen } = fullscreen;
   const showLatest = useCallback(() => notices.show({ text: "You're on the latest version of AttaCut.", tone: "info" }), [notices]);
   const updates = useUpdates({ ready, enabled: preferences.updateCheck, onLatest: showLatest, onError: notices.error });
   const temporarySnapping = useTemporarySnapping(!!panel || loading || !source, preferences.holdToSnap);
   const snapping = preferences.snapping || temporarySnapping;
   const [draggingFile, setDraggingFile] = useState(false);
   const mac = platform === "darwin";
   // The volume gesture carries the pre-mute level so unmuting restores it.
   const updateVolume = useCallback(
      (volume: number, restore: number) => {
         setMuted(volume === 0);
         setPreferences((current) => ({ ...current, volume: volume === 0 ? restore : volume }));
      },
      [setMuted, setPreferences]
   );
   // The export panel must never show its loader behind a click, and the idle prefetch
   // below waits out preview preparation first. Import it eagerly once a source exists.
   useEffect(() => {
      if (source) void loadExportPanel();
   }, [source]);
   const recent = useRecentFiles();
   useEffect(() => {
      if (!ready || loading) return;
      return prefetchModules([loadSettingsPanel, loadFramePanel, loadHelpPanel, loadAboutPanel]);
   }, [ready, loading]);
   // Problems with the timeline stop applying once it changes.
   const showEditProblem = useCallback((text: string, tone: "error" | "warning" = "error") => notices.show({ text, tone, key: "edit" }), [notices]);
   useEffect(() => notices.resolve("edit"), [editor.document, notices]);
   const { keyframes, reading: readingKeys } = useKeyframes({ source, snapping, loading, onError: notices.error });
   const editing = useEditorInteraction({ session, snapping, keyframes, onError: showEditProblem });
   const { timelineDocument, trimAnimating, setTrimming, remember, commit, seek, frameStep, setBoundary } = editing;
   const lastFrame = useLastFrame(source, frameStep);
   const waveform = useWaveform({ source, audioIndices, video });
   const skimmer = useSkimmer(source, video, preferences.skimming);
   useAppearance(preferences);
   // A panel's exit fade can outlive it; closing only clears the panel that is still current.
   const closePanel = () => setPanel((current) => (current === panel ? null : current));
   const openPanel = (next: EditorPanel) => {
      setFullscreen(false);
      setPanel(next);
   };
   const [settingsTab, setSettingsTab] = useState<"general" | "editing" | "shortcuts">("general");
   const openSettings = (tab: "general" | "editing") => {
      setSettingsTab(tab);
      openPanel("settings");
   };
   const onZoomReport = useCallback((percent: number) => setZoom(percent), []);
   const crop = {
      active: cropping,
      open: () => {
         setFullscreen(false);
         cropDraft.current = editor.document.crop;
         setCropping(true);
      },
      apply: () => {
         if (!cropping) return;
         setCropping(false);
         session.dispatch({ type: "crop", crop: cropDraft.current && fitCrop(primaryVideo(source!)!, cropDraft.current) });
      },
      cancel: () => setCropping(false),
   };
   const { commands, togglePlay } = useEditorCommands({
      session,
      editing,
      keyframes,
      readingKeys,
      snapping,
      zoom,
      job,
      onError: notices.error,
      onWarning: (text) => showEditProblem(text, "warning"),
      onInfo: (text) => notices.show({ text, tone: "info" }),
      view: {
         openPanel,
         openSettings,
         toggleFullscreen: () => setFullscreen((value) => !value),
         showClip: (clip, zoom) => setViewRequest((current) => ({ id: current.id + 1, start: clip.start, end: clip.end, zoom })),
         fit: () => setFitToken((value) => value + 1),
         zoom: (direction) => setZoomRequest((value) => ({ id: value.id + 1, direction })),
         confirmReset: () => setConfirmReset(true),
         openHelp: () => {
            setHelpTab("intro");
            openPanel("help");
         },
         // The palette is a top-layer dialog, so it opens over fullscreen video without leaving it.
         openPalette: () => {
            setPaletteOpening((value) => value + 1);
            setPanel("palette");
         },
         checkForUpdates: updates.check,
         crop,
      },
   });
   // The command handler checks live dialog state, so a panel's exit fade never blocks shortcuts. Only the menu needs the React-side flag.
   useCommands(
      commands,
      preferences.shortcuts,
      mac,
      !!menu,
      preferences.holdToSnap === "none" ? false : preferences.holdToSnap === "Control" ? (mac ? "Ctrl" : "Mod") : preferences.holdToSnap
   );
   return (
      <CommandContext.Provider
         value={{ commands, overrides: preferences.shortcuts, mac, held: editing.trimming || (loading && !!session.step), holdToSnap: preferences.holdToSnap }}
      >
         <div
            className={`app-shell ${draggingFile ? "file-over" : ""}`}
            onDragOver={(event) => {
               event.preventDefault();
               if (event.dataTransfer.types.includes("Files")) setDraggingFile(true);
            }}
            onDragLeave={(event) => {
               if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDraggingFile(false);
            }}
            onDrop={(event) => {
               event.preventDefault();
               setDraggingFile(false);
               const file = event.dataTransfer.files[0];
               if (file) {
                  const path = window.desktop.filePath(file);
                  if (path) void openPath(path);
               }
            }}
         >
            <Titlebar
               platform={platform}
               name={loading && session.opening ? session.opening.name : (projectName ?? source?.name ?? "New cut")}
               dirty={projectDirty}
               path={project?.path}
               update={updates.update}
               onError={notices.error}
            />
            <header className="toolbar">
               <MenuBar
                  menu={menu}
                  onMenu={setMenu}
                  commands={commands}
                  clock={clock}
                  shortcuts={preferences.shortcuts}
                  mac={mac}
                  recent={{ files: recent, open: (path) => void openPath(path), clear: () => void window.desktop.clearRecentFiles().catch(notices.error) }}
               />
               <TopActions commands={commands} clock={clock} />
            </header>
            <VideoMenu
               at={menu === "video" ? videoMenuAt : null}
               commands={commands}
               clock={clock}
               shortcuts={preferences.shortcuts}
               mac={mac}
               close={() => setMenu(null)}
            />
            <NoticeBanner notice={notice} onDismiss={notices.dismiss} />
            <main className="workspace">
               <div className="preview-workspace">
                  {source ? (
                     <Player
                        key={source.id}
                        skimmer={skimmer}
                        source={source}
                        seeker={seeker}
                        state={playbackState}
                        video={video}
                        playback={playback}
                        clock={clock}
                        clips={editor.document.clips}
                        keptOnly={preferences.keptOnly}
                        speed={session.player.speed}
                        onSpeed={session.player.setSpeed}
                        boosted={session.player.boosted}
                        onBoost={session.player.setBoosted}
                        volume={preferences.volume}
                        muted={muted}
                        audioIndices={audioIndices}
                        onAudio={changeAudio}
                        onVolume={updateVolume}
                        onSeek={seek}
                        fullscreen={fullscreen.presented}
                        returningFromFullscreen={fullscreen.returning}
                        onFullscreenReturnEnd={fullscreen.finishReturn}
                        onSetFullscreen={setFullscreen}
                        onTogglePlay={togglePlay}
                        onPlaying={(value) => {
                           setPlaying(value);
                           if (value) {
                              scrubber.stop();
                           }
                        }}
                        onFailure={() => {
                           playback.fail();
                           notices.show({
                              key: "playback",
                              tone: "error",
                              sticky: true,
                              text: "This video could not be played, but it can still be exported.",
                           });
                        }}
                        feedback={feedback}
                        onStepVolume={stepVolume}
                        poster={session.poster}
                        step={session.step}
                        folder={session.folder}
                        crop={editor.document.crop}
                        cropEditor={
                           cropping && (
                              <CropEditor
                                 video={primaryVideo(source)!}
                                 crop={editor.document.crop}
                                 blocked={!!menu}
                                 onChange={(next) => (cropDraft.current = next)}
                                 onApply={crop.apply}
                                 onCancel={crop.cancel}
                              />
                           )
                        }
                        onContextMenu={(at) => {
                           setVideoMenuAt({ ...at, from: "video" });
                           setMenu("video");
                        }}
                     />
                  ) : (
                     <EmptyState
                        onImport={() => void choose()}
                        loading={loading}
                        recent={recent}
                        onOpenRecent={(path) => void openPath(path)}
                        onRemoveRecent={(path) => void window.desktop.removeRecentFile(path).catch(notices.error)}
                     />
                  )}
                  <JobNotifications
                     sourceId={source?.id ?? null}
                     onLocate={session.locateSource}
                     onReload={() => void session.reloadSource()}
                     jobs={notifications}
                     onClear={() => setNotifications((current) => current.filter((item) => item.running))}
                     currentJob={job}
                     onDismiss={(id) => setNotifications((current) => current.filter((item) => item.id !== id))}
                     onError={notices.error}
                     onRetry={receiveJob}
                  />
               </div>
               {source && (
                  <div ref={dock} className={`editor-dock${trimAnimating ? " trim-animating" : ""}`}>
                     <Timeline
                        key={source.id}
                        skimmer={menu ? null : skimmer}
                        previewTime={session.player.getPreviewTime}
                        document={timelineDocument}
                        duration={source.duration}
                        frameStep={frameStep}
                        clock={clock}
                        fitToken={fitToken}
                        zoomRequest={zoomRequest}
                        viewRequest={viewRequest}
                        onZoom={onZoomReport}
                        keyframes={keyframes}
                        lastFrame={lastFrame}
                        snapping={snapping}
                        playing={playing || playWhenReady}
                        trimAnimating={trimAnimating}
                        carved={editing.carved}
                        waveform={waveform}
                        onSelect={(id) => remember(editor.document.clips.find((item) => item.id === id))}
                        onCommit={commit}
                        onSeek={seek}
                        onDraft={dragStore.set}
                        onContextMenu={(at) => {
                           setVideoMenuAt({ ...at, from: "timeline" });
                           setMenu("video");
                        }}
                        onTrimming={setTrimming}
                        initialView={session.openedView}
                        onView={session.reportView}
                     />
                     <Transport
                        document={timelineDocument}
                        clock={clock}
                        draftStore={dragStore}
                        source={source}
                        playing={playing || playWhenReady}
                        speed={session.player.speed}
                        onSpeed={session.player.setSpeed}
                        volume={preferences.volume}
                        muted={muted}
                        audioIndices={audioIndices}
                        onAudio={changeAudio}
                        onVolume={updateVolume}
                        onBoundary={setBoundary}
                        onFullscreen={() => setFullscreen(true)}
                        onSettings={() => openPanel("settings")}
                        zoom={zoom}
                        snapping={snapping}
                        readingKeys={readingKeys}
                     />
                  </div>
               )}
               {(loading || pushing || !ready) && (
                  <div
                     className={`loading-overlay${loading || !ready ? "" : " opened"}`}
                     role="status"
                     aria-label={loading || pushing ? "Opening video" : "Starting"}
                  >
                     {loading || pushing ? (
                        <LoadingEditor opening={session.opening} step={session.step} folder={session.folder} opened={!loading} />
                     ) : (
                        <LoadingEditor label="Starting…" opening={null} />
                     )}
                  </div>
               )}
            </main>
            {panel === "palette" && (
               <CommandPalette
                  key={paletteOpening}
                  recent={{ files: recent.filter((file) => file.path !== (project?.path ?? source?.path)), open: (path) => void openPath(path) }}
                  times={
                     source && !loading
                        ? {
                             context: {
                                start: editing.clip?.start ?? 0,
                                end: editing.clip?.end ?? source.duration,
                                playhead: clock.getFrame(),
                                frameRate: primaryVideo(source)?.frameRate || null,
                             },
                             clips: editor.document.clips,
                             duration: source.duration,
                             seek: (time, clip) => seek(time, false, true, clip && "start", clip && (clip.start + clip.end) / 2),
                          }
                        : null
                  }
                  onClose={closePanel}
               />
            )}
            <Suspense key={panel} fallback={null}>
               {panel === "scenes" && source && (
                  <DetectionPanel
                     key={source.id}
                     source={source}
                     document={editor.document}
                     minimum={minClipLength(frameStep)}
                     audio={analysisAudioTrack(
                        audioStreams(source),
                        exportDraft?.sourceId === source.id
                           ? exportDraft.audioTracks
                           : resolveAudioSelection(audioStreams(source), preferences.exportAudio, true)
                     )}
                     onApply={editing.carve}
                     onClose={() => setPanel(null)}
                  />
               )}
               {panel === "export" && source && (
                  <ExportPanel
                     draft={exportDraft}
                     onDraft={setExportDraft}
                     source={source}
                     clips={editor.document.clips}
                     crop={editor.document.crop}
                     windows={platform === "win32"}
                     preferences={preferences}
                     onPreferences={setPreferences}
                     onClose={closePanel}
                     onStarted={(started) => receiveJob(started, true)}
                     onBeforeSourceReplace={beforeSourceReplace}
                     onSourceReplaceStartFailed={sourceReplaceStartFailed}
                     onHelp={(topic) => {
                        setHelpTab(topic);
                        setExportHelp(true);
                     }}
                  />
               )}
               {panel === "frame" && source && (
                  <FramePanel
                     source={source}
                     crop={editor.document.crop}
                     video={video}
                     clock={clock}
                     seeker={seeker}
                     preferences={preferences}
                     onPreferences={setPreferences}
                     onSaved={(path) =>
                        notices.show({
                           text: `Saved "${path.replaceAll("\\", "/").split("/").at(-1)}".`,
                           tone: "info",
                           passing: true,
                           action: { label: "Show in folder", icon: faFolderOpen, run: () => void window.desktop.revealOutput(path).catch(notices.error) },
                        })
                     }
                     onClose={closePanel}
                  />
               )}
               {(panel === "settings" || panel === "shortcuts") && (
                  <SettingsPanel
                     preferences={preferences}
                     onChange={setPreferences}
                     onClose={closePanel}
                     mac={mac}
                     initialTab={panel === "shortcuts" ? "shortcuts" : settingsTab}
                     onTabChange={setSettingsTab}
                     source={source}
                     clips={editor.document.clips}
                  />
               )}
               {(panel === "help" || (panel === "export" && exportHelp)) && (
                  <HelpPanel
                     initialTab={helpTab}
                     onClose={() => {
                        if (exportHelp) setExportHelp(false);
                        else setPanel((current) => (current === "help" ? null : current));
                     }}
                  />
               )}
               {panel === "about" && <AboutPanel version={version} onClose={closePanel} />}
               {panel === "report" && <ReportBugPanel onClose={closePanel} />}
            </Suspense>
            {confirmReset && (
               <Modal title="Reset AttaCut?" onClose={() => setConfirmReset(false)} className="modal-small">
                  <div className="modal-body">
                     <p>Your settings, recent files and saved cuts are cleared. Your videos and projects are not touched.</p>
                  </div>
                  <div className="modal-footer">
                     <Button onClick={() => setConfirmReset(false)}>Cancel</Button>
                     <Button
                        variant="danger"
                        icon={faTriangleExclamation}
                        onClick={() => {
                           setConfirmReset(false);
                           void factoryReset();
                        }}
                     >
                        Reset
                     </Button>
                  </div>
               </Modal>
            )}
            {draggingFile && (
               <div className="drop-overlay">
                  <FontAwesomeIcon icon={faFolderOpen} />
                  <span>Drop to open a video or project</span>
               </div>
            )}
         </div>
      </CommandContext.Provider>
   );
}
