import type { FrameRequest, WaveformRequest } from "./media-requests";
import type { Preferences } from "./preferences";
import type { ProjectOutline, SavedSession } from "./editing";
import type { SessionInput } from "./session-codec";
import type { DetectedRange, FolderNeighbors, MediaSource, RangeDetection, ScrubAudio, SourceFileStatus } from "./media";
import type { RecentEntry } from "./recent";
import type {
   PlanRequest,
   AnalyzeRequest,
   ExportApproval,
   ExportPlan,
   ExportDestinations,
   CutReport,
   ExportJob,
   RecoveredExport,
   EndCardPlan,
   EndCardStills,
   EndCardVideo,
} from "./export";
import type { RendererError } from "./bug-report";
export interface Bootstrap {
   warning: string | null;
   preferences: Preferences;
   session: SavedSession | null;
   platform: string;
   version: string;
   initialFile: string | null;
}
export interface AvailableUpdate {
   version: string;
   name: string;
   url: string;
   mode: "automatic" | "download" | "releases";
   notApplied?: boolean;
}
export interface UpdateStatus {
   /** "installing" follows an explicit restart: it can wait for an export, then hands over to the installer. */
   phase: "downloading" | "ready" | "downloaded" | "error" | "installing" | "not-applied";
   version: string;
   percent: number | null;
   message?: string;
   path?: string;
   waitingFor?: "export";
}
export interface DesktopApi {
   bootstrap(): Promise<Bootstrap>;
   checkForUpdate(): Promise<AvailableUpdate | null>;
   downloadUpdate(version: string): Promise<void>;
   restartToUpdate(): Promise<void>;
   cancelUpdateRestart(): Promise<void>;
   /** The update a previous restart tried and failed to apply, reported once. */
   takeUpdateOutcome(): Promise<AvailableUpdate | null>;
   onUpdateStatus(listener: (status: UpdateStatus) => void): () => void;
   chooseSource(): Promise<string | null>;
   /** `remember` lists the file in recent files. Stepping through a folder doesn't, until the timeline is edited. */
   openSource(path: string, remember?: boolean): Promise<MediaSource>;
   /** The videos before and after this one in its folder. `warm` starts reading them, so stepping there is quick. */
   folderNeighbors(path: string, warm: boolean): Promise<FolderNeighbors>;
   /** A still of the frame at `time` as a data URL, when one is stored or is being made. The open video gets a first-frame one made, and so does any other with `make`. */
   thumbnail(path: string, time?: number, make?: boolean): Promise<string | null>;
   /** Makes a still of the frame the open video is left on, which it reopens with. */
   keepStill(sourceId: string, time: number): Promise<void>;
   openProject(path: string): Promise<{ source: MediaSource; session: SavedSession } | null>;
   /** A project's cuts and length, read without probing its video, for the loading editor. */
   peekProject(path: string): Promise<ProjectOutline>;
   /** Recently opened videos and projects, newest first, with files that have since moved flagged. */
   recentFiles(): Promise<RecentEntry[]>;
   removeRecentFile(path: string): Promise<void>;
   clearRecentFiles(): Promise<void>;
   recentSession(path: string): Promise<SavedSession | null>;
   onRecentFilesChanged(listener: () => void): () => void;
   saveProject(session: SessionInput, saveAs?: boolean): Promise<SavedSession | null>;
   confirmProject(session: SessionInput): Promise<"save" | "discard" | "cancel">;
   closeSource(): Promise<void>;
   /** Ask where the open video's original went. Null when the person cancels. */
   locateSource(sourceId: string): Promise<SourceFileStatus | null>;
   onSourceFile(listener: (status: SourceFileStatus) => void): () => void;
   filePath(file: File): string;
   chooseDirectory(current: string): Promise<string | null>;
   savePreferences(value: Preferences): Promise<void>;
   saveSession(value: SessionInput): Promise<void>;
   factoryReset(): Promise<void>;
   setWindowTitle(title: string): Promise<void>;
   /** Every frame and keyframe of the primary video in source ticks, sorted. */
   frames(sourceId: string): Promise<{ frames: Float64Array; keys: Float64Array }>;
   autoDetectCuts(request: { sourceId: string; requestId: string; threshold: number }): Promise<number[]>;
   detectRanges(request: { sourceId: string; requestId: string; detection: RangeDetection }): Promise<DetectedRange[]>;
   cancelDetection(requestId: string): Promise<void>;
   /** Where a branded page that TikTok, Instagram or CapCut added to the end starts, or null. */
   endCard(sourceId: string): Promise<number | null>;
   /** The videos in this one's folder, itself included, in order. */
   folderVideos(path: string): Promise<string[]>;
   /** Looks for an end card in a file. Null when there is none, or with `skipCut` when its trimmed file already exists. */
   checkEndCard(path: string, skipCut: boolean): Promise<EndCardVideo | null>;
   endCardStills(id: string): Promise<EndCardStills>;
   /** What saving the checked videos without their end cards would do. `open` is what the export panel asks for the open video. The others follow its folder and format, and `pattern` names them. */
   planEndCards(ids: string[], open: PlanRequest, pattern: string): Promise<EndCardPlan>;
   cutEndCards(planId: string, approval?: ExportApproval): Promise<ExportJob>;
   /** Stops looking and forgets what was found. */
   clearEndCards(): Promise<void>;
   writeClipboard(text: string): Promise<void>;
   scrubAudio(sourceId: string, streamIndices: number[], time?: number): Promise<ScrubAudio | null>;
   cancelScrub(): Promise<void>;
   waveformStart(request: WaveformRequest): Promise<{ rate: number; buckets: number } | null>;
   cancelWaveform(requestId: string): Promise<void>;
   onWaveformChunk(
      listener: (chunk: { sourceId: string; requestId: string; rate: number; offset: number; peaks: Uint8Array; priority?: boolean; stored?: boolean }) => void
   ): () => void;
   cancelExportAnalysis(): Promise<void>;
   flushState(value: { preferences: Preferences; session: SessionInput | null; closing?: boolean; cancelClose?: boolean }): Promise<void>;
   onFlush(listener: () => void): () => void;
   flushStarted(): void;
   onOpenFile(listener: (path: string) => void): () => void;
   exportFrame(request: FrameRequest): Promise<string>;
   /** Puts the frame at `time` on the clipboard as a picture. */
   copyFrame(sourceId: string, time: number): Promise<void>;
   planExport(request: PlanRequest): Promise<ExportPlan>;
   checkExportDestinations(request: PlanRequest): Promise<ExportDestinations>;
   analyzeExport(request: AnalyzeRequest): Promise<CutReport[]>;
   /** Makes the files ahead of time without saving them. Null throws them away. */
   prepareExport(request: PlanRequest | null): Promise<void>;
   startExport(planId: string, approval?: ExportApproval): Promise<ExportJob>;
   cancelExport(): Promise<void>;
   retryExport(jobId: string): Promise<ExportJob>;
   /** Exports an earlier crash interrupted while replacing a file, reported once. */
   takeRecoveredExports(): Promise<RecoveredExport[]>;
   revealOutput(path: string): Promise<void>;
   /** Shows the open video in the system file manager. */
   revealSource(): Promise<void>;
   openOutput(path: string): Promise<void>;
   openExternal(url: string): Promise<void>;
   openNotices(): Promise<void>;
   exportDiagnostics(): Promise<boolean>;
   exportLogs(): Promise<string | null>;
   /** Saves the logs to Downloads, shows them, and opens the bug form on GitHub. */
   reportBug(): Promise<string>;
   reportError(error: RendererError): Promise<void>;
   windowAction(action: "minimize" | "maximize" | "close" | "enterFullscreen" | "exitFullscreen"): void;
   rendererReady(): void;
   onJob(listener: (job: ExportJob) => void): () => void;
   onCommand(listener: (command: string) => void): () => void;
   onWindowFullscreen(listener: (value: boolean) => void): () => void;
   onWindowMaximized(listener: (value: boolean) => void): () => void;
}
