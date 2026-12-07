import type { z } from "zod";
import type { DesktopApi } from "./desktop";
import type { ipcRequestSchemas } from "./ipc-requests";
type Result<K extends keyof DesktopApi> = Awaited<ReturnType<DesktopApi[K]>>;
interface IpcResponses {
   "app:bootstrap": Result<"bootstrap">;
   "update:check": Result<"checkForUpdate">;
   "update:download": void;
   "update:restart": void;
   "update:cancel-restart": void;
   "update:outcome": Result<"takeUpdateOutcome">;
   "source:choose": string | null;
   "source:open": Result<"openSource">;
   "source:neighbors": Result<"folderNeighbors">;
   "source:thumbnail": Result<"thumbnail">;
   "source:keep-still": void;
   "project:open": Result<"openProject">;
   "project:peek": Result<"peekProject">;
   "recent:list": Result<"recentFiles">;
   "recent:remove": void;
   "recent:clear": void;
   "recent:session": Result<"recentSession">;
   "project:save": Result<"saveProject">;
   "project:confirm": Result<"confirmProject">;
   "source:close": void;
   "source:locate": Result<"locateSource">;
   "source:keyframes": number[];
   "source:scenes": number[];
   "source:ranges": Result<"detectRanges">;
   "source:cancel-detection": void;
   "clipboard:write": void;
   "source:frame-time": number;
   "source:frame-times": number[];
   "directory:choose": string | null;
   "preferences:save": void;
   "session:save": void;
   "state:flush": void;
   "app:factory-reset": void;
   "window:title": void;
   "preview:prepare": string;
   "preview:cancel": void;
   "audio:scrub": Result<"scrubAudio">;
   "audio:cancel": void;
   "waveform:start": Result<"waveformStart">;
   "waveform:cancel": void;
   "waveform:activity": void;
   "waveform:region": void;
   "frame:export": string;
   "export:plan": Result<"planExport">;
   "export:check-destinations": Result<"checkExportDestinations">;
   "export:analyze": Result<"analyzeExport">;
   "export:cancel-analysis": void;
   "export:start": Result<"startExport">;
   "export:cancel": void;
   "export:retry": Result<"retryExport">;
   "export:recovered": Result<"takeRecoveredExports">;
   "output:open": void;
   "output:reveal": void;
   "open:external": void;
   "notices:open": void;
   "diagnostics:export": boolean;
   "logs:export": string | null;
   "logs:report": string;
   "logs:renderer-error": void;
}
export type IpcCalls = { [K in keyof IpcResponses]: { request: z.input<(typeof ipcRequestSchemas)[K]>; response: IpcResponses[K] } };
export type IpcRequest<K extends keyof IpcCalls> = z.output<(typeof ipcRequestSchemas)[K]>;
/** Push and fire-and-forget channels. Names live here so a rename cannot silently break a listener. */
export const IpcEvents = {
   jobProgress: "export:progress",
   updateStatus: "update:status",
   waveformChunk: "waveform:chunk",
   flush: "app:flush",
   flushStarted: "app:flush-started",
   openFile: "app:open-file",
   command: "app:command",
   recentChanged: "recent:changed",
   windowAction: "window:action",
   windowFullscreen: "window:fullscreen",
   rendererReady: "app:renderer-ready",
   sourceFile: "source:file",
} as const;
