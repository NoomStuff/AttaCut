import { useEditorCommands } from "./editor/useEditorCommands";
import type { EditorPanel } from "./editor/useEditorCommands";
import { useEditorInteraction } from "./editor/useEditorInteraction";
import { useEditorSession } from "./editor/useEditorSession";
import type { EditorNotice } from "./editor/useEditorSession";
import { useAppearance } from "./lib/appearance";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import type { ExportJob } from "../../shared/types";
import { audioStreams } from "../../shared/media";
import { minClipLength } from "./editor/model";
import { analysisAudioTrack, resolveAudioSelection } from "./playback/audioSelection";
import { CommandContext, useCommands } from "./editor/commands";
import { createDraftStore } from "./editor/draftStore";
import { Button, Modal } from "./components/Controls";
import { Player } from "./components/Player";
import { Timeline } from "./components/Timeline";
import { Transport } from "./components/Transport";
import { LoadingEditor } from "./components/LoadingEditor";
import { TopActions } from "./components/TopActions";
import { Titlebar } from "./components/Titlebar";
import { VideoMenu } from "./components/VideoMenu";
import { MenuBar } from "./components/MenuBar";
import { NoticeBanner } from "./components/NoticeBanner";
import { JobNotifications } from "./components/JobNotifications";
import { EmptyState } from "./components/EmptyState";
import { CommandPalette } from "./components/CommandPalette";
import type { ExportDraft } from "./export/useExport";
import type { HelpTab } from "./components/HelpPanel";
import { prefetchModules } from "./lib/prefetch";
import { useKeyframes } from "./lib/keyframes";
import { useWaveform } from "./lib/waveform";
import { useTemporarySnapping } from "./lib/temporarySnapping";
import { useFullscreen } from "./lib/fullscreen";
import { useUpdates } from "./lib/updates";
import { useIconHover, usePressFeedback } from "./lib/motion";
import { useRecentFiles } from "./lib/recent";
import { useStageNudge } from "./lib/stageStep";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { faFolderOpen } from "@fortawesome/free-solid-svg-icons";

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
   const [helpTab, setHelpTab] = useState<HelpTab>("intro");
   const [exportHelp, setExportHelp] = useState(false);
   const [menu, setMenu] = useState<string | null>(null);
   const [videoMenuAt, setVideoMenuAt] = useState<{ x: number; y: number } | null>(null);
   const [confirmReset, setConfirmReset] = useState(false);
   const [error, setError] = useState<EditorNotice | null>(null);
   const showError = useCallback((message: string | null) => setError(message === null ? null : { text: message, tone: "error" }), []);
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
   const session = useEditorSession({
      setError,
      showError,
      onJob: receiveJob,
      onWorkspaceReset: (reason) => {
         setMenu(null);
         setPanel(null);
         setExportHelp(false);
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
      restore,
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
      url,
      preparing,
      playWhenReady,
      audioIndices,
      videoRef,
      clock,
      seeker,
      scrubber,
      preparePreview,
      changeAudio,
      feedback,
      stepVolume,
   } = session.player;
   const fullscreen = useFullscreen(!!source);
   const dock = useRef<HTMLDivElement>(null);
   useStageNudge(session.step, dock);
   const { setFullscreen } = fullscreen;
   const showLatest = useCallback(() => setError({ text: "You're on the latest version of AttaCut.", tone: "info" }), []);
   const updates = useUpdates({ ready, enabled: preferences.updateCheck, onLatest: showLatest, onError: showError });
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
      if (!ready || loading || preparing) return;
      return prefetchModules([loadSettingsPanel, loadFramePanel, loadHelpPanel, loadAboutPanel]);
   }, [ready, loading, preparing]);
   const { keyframes, reading: readingKeys } = useKeyframes({ source, snapping, loading, preparing, videoRef, onError: showError });
   const editing = useEditorInteraction({ session, snapping, keyframes, onError: showError });
   const { timelineDocument, trimAnimating, setTrimming, remember, commit, seek, frameStep, setBoundary } = editing;
   const waveformMediaId = url.startsWith("media://source/") ? decodeURIComponent(new URL(url).pathname.slice(1)) : null;
   // Hold the waveform decode while a preview prepares, so it does not compete for disk and CPU. Then decode from the compact preview. A failed or skipped preparation decodes the source itself.
   const waveformDecodeId = source && (preparing ? null : waveformMediaId && waveformMediaId !== source.id ? waveformMediaId : source.id);
   const waveform = useWaveform({ source, enabled: preferences.waveform, audioIndices, decodeMediaId: waveformDecodeId, videoRef, seeker });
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
   const { commands, togglePlay } = useEditorCommands({
      session,
      editing,
      keyframes,
      readingKeys,
      snapping,
      zoom,
      job,
      onError: showError,
      onWarning: (text) => setError({ text, tone: "warning" }),
      onInfo: (text) => setError({ text, tone: "info" }),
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
         openPalette: () => setPanel("palette"),
         checkForUpdates: updates.check,
      },
   });
   // The command handler checks live dialog state, so a panel's exit fade never blocks shortcuts. Only the menu needs the React-side flag.
   useCommands(
      commands,
      preferences.shortcuts,
      mac,
      !!menu,
      preferences.holdToSnap === "none" ? false : preferences.holdToSnap === "Control" ? (mac ? "Ctrl" : "Mod") : preferences.holdToSnap,
      // Space shows the play or pause mark over the video. The transport's own button doesn't.
      (id) => {
         if (id === "play") feedback.show({ kind: "play", playing: playback.get().intent !== "paused" });
      }
   );
   return (
      <CommandContext.Provider value={{ commands, overrides: preferences.shortcuts, mac, holdToSnap: preferences.holdToSnap }}>
         <div
            className={`app-shell ${draggingFile ? "file-over" : ""}`}
            onDragOver={(event) => {
               event.preventDefault();
               setDraggingFile(true);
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
               onError={showError}
            />
            <header className="toolbar">
               <MenuBar
                  menu={menu}
                  onMenu={setMenu}
                  commands={commands}
                  clock={clock}
                  shortcuts={preferences.shortcuts}
                  mac={mac}
                  recent={{ files: recent, open: (path) => void openPath(path), clear: () => void window.desktop.clearRecentFiles().catch(showError) }}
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
            <NoticeBanner
               notice={error}
               onDismiss={() => setError(null)}
               action={
                  error?.action ? (
                     <Button onClick={error.action.run}>{error.action.label}</Button>
                  ) : (
                     restore && <Button onClick={() => void choose(restore)}>Locate video</Button>
                  )
               }
            />
            <main className="workspace">
               <div className="preview-workspace">
                  {source ? (
                     <Player
                        key={source.id}
                        source={source}
                        seeker={seeker}
                        state={playbackState}
                        videoRef={videoRef}
                        playback={playback}
                        clock={clock}
                        clips={editor.document.clips}
                        keptOnly={preferences.keptOnly}
                        speed={session.player.speed}
                        onSpeed={session.player.setSpeed}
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
                        onAudioFallback={() => void preparePreview(source, audioIndices, playback.get().transcode, playback.get().intent !== "paused")}
                        onFailure={() => {
                           if (!source) return;
                           const requested = playback.get().intent !== "paused";
                           if (requested) playback.request(true);
                           if (playback.get().transcode) {
                              if (session.player.abandonStream(source, audioIndices)) return;
                              playback.fail();
                              showError("This video could not be played, but it can still be exported.");
                              return;
                           }
                           void preparePreview(source, audioIndices, true, requested);
                        }}
                        feedback={feedback}
                        onStepVolume={stepVolume}
                        poster={session.poster}
                        step={session.step}
                        folder={session.folder}
                        onContextMenu={(at) => {
                           setVideoMenuAt(at);
                           setMenu("video");
                        }}
                     />
                  ) : (
                     <EmptyState onImport={() => void choose()} loading={loading} mac={mac} recent={recent} onOpenRecent={(path) => void openPath(path)} />
                  )}
                  <JobNotifications
                     sourceId={source?.id ?? null}
                     onLocate={session.locateSource}
                     onReload={() => void session.reloadSource()}
                     jobs={notifications}
                     onClear={() => setNotifications((current) => current.filter((item) => item.running))}
                     currentJob={job}
                     onDismiss={(id) => setNotifications((current) => current.filter((item) => item.id !== id))}
                     onError={showError}
                     onRetry={receiveJob}
                  />
               </div>
               {source && (
                  <div ref={dock} className={`editor-dock${trimAnimating ? " trim-animating" : ""}`}>
                     <Timeline
                        key={source.id}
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
                        snapping={snapping}
                        playing={playing || playWhenReady}
                        trimAnimating={trimAnimating}
                        waveform={preferences.waveform ? waveform : null}
                        onSelect={(id) => remember(editor.document.clips.find((item) => item.id === id))}
                        onCommit={commit}
                        onSeek={seek}
                        onDraft={dragStore.set}
                        onTrimming={setTrimming}
                        initialView={session.openedView}
                        onView={session.reportView}
                     />
                     <Transport
                        document={timelineDocument}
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
               {(loading || !ready) && (
                  <div className="loading-overlay" role="status" aria-label={loading ? "Opening video" : "Starting"}>
                     {loading ? (
                        <LoadingEditor opening={session.opening} step={session.step} folder={session.folder} />
                     ) : (
                        <LoadingEditor label="Starting..." opening={null} />
                     )}
                  </div>
               )}
            </main>
            {panel === "palette" && (
               <CommandPalette
                  recent={{ files: recent.filter((file) => file.path !== (project?.path ?? source?.path)), open: (path) => void openPath(path) }}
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
                     onApply={commit}
                     onClose={() => setPanel(null)}
                  />
               )}
               {panel === "export" && source && (
                  <ExportPanel
                     draft={exportDraft}
                     onDraft={setExportDraft}
                     source={source}
                     clips={editor.document.clips}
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
                     videoRef={videoRef}
                     clock={clock}
                     seeker={seeker}
                     preferences={preferences}
                     onPreferences={setPreferences}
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
               <Modal title="Reset AttaCut?" onClose={() => setConfirmReset(false)} className="reset-confirm">
                  <div className="modal-body">Preferences and the saved editing session return to factory defaults. Your video files are not touched.</div>
                  <div className="modal-footer">
                     <Button onClick={() => setConfirmReset(false)}>Cancel</Button>
                     <Button
                        variant="danger"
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
