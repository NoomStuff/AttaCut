import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { DesktopApi, ExportJob, SourceFileStatus, UpdateStatus } from "../shared/types";
import { IpcEvents, type IpcCalls } from "../shared/ipc";
import type { IpcResult } from "../shared/failure";
async function invoke<K extends keyof IpcCalls>(
   channel: K,
   ...args: IpcCalls[K]["request"] extends void ? [] : [IpcCalls[K]["request"]]
): Promise<IpcCalls[K]["response"]> {
   const result = (await ipcRenderer.invoke(channel, ...args)) as IpcResult<IpcCalls[K]["response"]>;
   if (!result.ok) throw result.error;
   return result.value;
}
function listen<T>(channel: string, callback: (value: T) => void): () => void {
   const handler = (_event: Electron.IpcRendererEvent, value: T) => callback(value);
   ipcRenderer.on(channel, handler);
   return () => {
      ipcRenderer.removeListener(channel, handler);
   };
}
const api: DesktopApi = {
   bootstrap: () => invoke("app:bootstrap"),
   checkForUpdate: () => invoke("update:check"),
   downloadUpdate: (version) => invoke("update:download", version),
   restartToUpdate: () => invoke("update:restart"),
   cancelUpdateRestart: () => invoke("update:cancel-restart"),
   takeUpdateOutcome: () => invoke("update:outcome"),
   onUpdateStatus: (callback) => listen<UpdateStatus>(IpcEvents.updateStatus, callback),
   chooseSource: () => invoke("source:choose"),
   openSource: (path, remember = true) => invoke("source:open", { path, remember }),
   folderNeighbors: (path, warm) => invoke("source:neighbors", { path, warm }),
   thumbnail: (path, time = 0, make = false) => invoke("source:thumbnail", { path, time, make }),
   keepStill: (sourceId, time) => invoke("source:keep-still", { sourceId, time }),
   openProject: (path) => invoke("project:open", path),
   peekProject: (path) => invoke("project:peek", path),
   recentFiles: () => invoke("recent:list"),
   removeRecentFile: (path) => invoke("recent:remove", path),
   clearRecentFiles: () => invoke("recent:clear"),
   recentSession: (path) => invoke("recent:session", path),
   onRecentFilesChanged: (callback) => listen<void>(IpcEvents.recentChanged, callback),
   saveProject: (session, saveAs = false) => invoke("project:save", { session, saveAs }),
   confirmProject: (session) => invoke("project:confirm", session),
   closeSource: () => invoke("source:close"),
   locateSource: (sourceId) => invoke("source:locate", sourceId),
   onSourceFile: (callback) => listen<SourceFileStatus>(IpcEvents.sourceFile, callback),
   filePath: (file) => webUtils.getPathForFile(file),
   chooseDirectory: (current) => invoke("directory:choose", current),
   savePreferences: (value) => invoke("preferences:save", value),
   saveSession: (value) => invoke("session:save", value),
   factoryReset: () => invoke("app:factory-reset"),
   setWindowTitle: (title) => invoke("window:title", title),
   frames: (sourceId) => invoke("source:frames", sourceId),
   autoDetectCuts: (request) => invoke("source:scenes", request),
   detectRanges: (request) => invoke("source:ranges", request),
   cancelDetection: (requestId) => invoke("source:cancel-detection", requestId),
   endCard: (sourceId) => invoke("source:end-card", sourceId),
   folderVideos: (path) => invoke("end-cards:folder", path),
   checkEndCard: (path, skipCut) => invoke("end-cards:check", { path, skipCut }),
   endCardStills: (id) => invoke("end-cards:stills", id),
   planEndCards: (ids, open, pattern) => invoke("end-cards:plan", { ids, open, pattern }),
   cutEndCards: (id, approval) => invoke("end-cards:cut", { id, approval }),
   clearEndCards: () => invoke("end-cards:clear"),
   writeClipboard: (text) => invoke("clipboard:write", text),
   scrubAudio: (sourceId, streamIndices, time = 0) => invoke("audio:scrub", { sourceId, streamIndices, time }),
   cancelScrub: () => invoke("audio:cancel"),
   waveformStart: (request) => invoke("waveform:start", request),
   cancelWaveform: (requestId) => invoke("waveform:cancel", { requestId }),
   onWaveformChunk: (callback) => listen(IpcEvents.waveformChunk, callback),
   cancelExportAnalysis: () => invoke("export:cancel-analysis"),
   flushState: (value) => invoke("state:flush", value),
   onFlush: (callback) => listen<void>(IpcEvents.flush, callback),
   flushStarted: () => ipcRenderer.send(IpcEvents.flushStarted),
   onOpenFile: (callback) => listen<string>(IpcEvents.openFile, callback),
   exportFrame: (request) => invoke("frame:export", request),
   copyFrame: (sourceId, time) => invoke("frame:copy", { sourceId, time }),
   planExport: (request) => invoke("export:plan", request),
   checkExportDestinations: (request) => invoke("export:check-destinations", request),
   analyzeExport: (request) => invoke("export:analyze", request),
   prepareExport: (request) => invoke("export:prepare", request),
   startExport: (id, approval) => invoke("export:start", { id, approval }),
   cancelExport: () => invoke("export:cancel"),
   retryExport: (id) => invoke("export:retry", id),
   takeRecoveredExports: () => invoke("export:recovered"),
   revealOutput: (path) => invoke("output:reveal", path),
   revealSource: () => invoke("source:reveal"),
   openOutput: (path) => invoke("output:open", path),
   openExternal: (url) => invoke("open:external", url),
   openNotices: () => invoke("notices:open"),
   exportDiagnostics: () => invoke("diagnostics:export"),
   exportLogs: () => invoke("logs:export"),
   reportBug: () => invoke("logs:report"),
   reportError: (error) => invoke("logs:renderer-error", error),
   windowAction: (action) => ipcRenderer.send(IpcEvents.windowAction, action),
   rendererReady: () => ipcRenderer.send(IpcEvents.rendererReady),
   onJob: (callback) => listen<ExportJob>(IpcEvents.jobProgress, callback),
   onCommand: (callback) => listen<string>(IpcEvents.command, callback),
   onWindowFullscreen: (callback) => listen<boolean>(IpcEvents.windowFullscreen, callback),
   onWindowMaximized: (callback) => listen<boolean>(IpcEvents.windowMaximized, callback),
};
contextBridge.exposeInMainWorld("desktop", api);
