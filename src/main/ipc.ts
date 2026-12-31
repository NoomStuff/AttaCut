import { app, clipboard, ClipboardItem, dialog, ipcMain, net, shell, type BrowserWindow } from "electron";
import { isPackagedApp } from "./identity.ts";
import type { IpcTestAdapter } from "./ipc-test-adapter";
import { appFailure } from "./failure";
import type { IpcResult } from "../shared/failure";
import { existsSync } from "node:fs";
import { join, resolve, dirname, basename } from "node:path";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { samePath, statOrNull } from "./files";
import type { AvailableUpdate, RecoveredExport, SavedSession } from "../shared/types";
import { projectExtension, projectExtensions, projectHasChanges, discardProjectChanges } from "../shared/project";
import { readProject, projectSourcePaths, validateProjectSource, writeProject, updateProjectSource } from "./project-document";
import { diagnosticReport, recordDiagnostic, recordAssessment, protectDiagnosticDestination } from "./diagnostics";
import { currentAppLog, keepPrivate, log } from "./app-log";
import { logArchive, systemDescription, systemDetails } from "./log-archive";
import { bugReportUrl, logArchiveName } from "../shared/bug-report";
import { describeSource } from "./source-summary";
import { mediaCore } from "./media/core";
import { publishOutput } from "./media/publish";
import { withTemporaryOutput } from "./media/transaction";
import { fileURLToPath } from "node:url";
import { ipcRequestSchemas } from "../shared/ipc-requests";
import { IpcEvents, type IpcCalls, type IpcRequest } from "../shared/ipc";
import { exportFrame, frameImage } from "./media/frame.ts";
import { videoExtensions } from "./media/formats.ts";
import { fetchAvailableUpdate, updateEndpoints, type UpdateManager } from "./update-manager.ts";
import type { SourceSession } from "./source-session.ts";
import type { ExportService } from "./exports.ts";
import type { EndCards } from "./end-cards";
import type { Storage } from "./storage.ts";
import type { RecentFiles } from "./recent.ts";
import type { FolderNeighbors, MediaSource } from "../shared/media.ts";
import type { SourceProbe } from "./source-probe.ts";
import type { Thumbnails } from "./thumbnails.ts";
import { folderNeighbors, folderVideos } from "./folder.ts";

const currentDirectory = fileURLToPath(new URL(".", import.meta.url));

export function registerIpc({
   window,
   storage,
   recent,
   sourceSession,
   sourceProbe,
   thumbnails,
   exportsService,
   endCards,
   takeInitialFile,
   onFlushed,
   updates,
   onRestartToUpdate,
   onCancelUpdateRestart,
   takeUpdateOutcome,
   takeRecoveredExports,
   testing = null,
}: {
   window: BrowserWindow;
   storage: Storage;
   recent: RecentFiles;
   sourceSession: SourceSession;
   sourceProbe: SourceProbe;
   thumbnails: Thumbnails;
   exportsService: ExportService;
   endCards: EndCards;
   takeInitialFile: () => string | null;
   onFlushed: (proceed?: boolean) => void;
   updates: UpdateManager;
   onRestartToUpdate: () => void;
   onCancelUpdateRestart: () => void;
   takeUpdateOutcome: () => Promise<AvailableUpdate | null>;
   takeRecoveredExports: () => Promise<RecoveredExport[]>;
   testing?: IpcTestAdapter | null;
}): void {
   const frameOutputs = new Set<string>();
   const recoveredOutputs = new Set<string>();
   // The final close snapshot outranks delayed autosaves. A cancelled close releases them again,
   // so the live edit stays recoverable.
   let closingSnapshot: Promise<boolean> | null = null;
   let openSequence = 0;
   const getSource = (id: string) => sourceSession.get(id);
   const sourceWithAudio = (id: string, indices: number[]) => {
      const source = getSource(id);
      if (indices.some((index) => !source.streams.some((stream) => stream.type === "audio" && stream.index === index)))
         throw new Error("Audio track not found.");
      return source;
   };
   const forgetSourceWork = () => {
      exportsService.cancelPlanning();
      frameOutputs.clear();
   };
   const confirmProject = async (session: SavedSession): Promise<"save" | "discard" | "cancel"> => {
      if (!projectHasChanges(session)) return "discard";
      const { response } = await dialog.showMessageBox(window, {
         type: "question",
         message: `Save changes to "${basename(session.project!.path)}"?`,
         buttons: ["Save", "Don't save", "Cancel"],
         defaultId: 0,
         cancelId: 2,
      });
      return (["save", "discard", "cancel"] as const)[response] ?? "cancel";
   };
   const saveProject = async (session: SavedSession, saveAs: boolean): Promise<SavedSession | null> => {
      let path = saveAs ? undefined : session.project?.path;
      if (!path) {
         const result = await dialog.showSaveDialog(window, {
            title: "Save project",
            defaultPath:
               session.project?.path ?? join(dirname(session.path), `${basename(session.path, sourceSession.current?.extension)}.${projectExtension}`),
            filters: [{ name: "AttaCut project", extensions: projectExtensions }],
         });
         if (result.canceled || !result.filePath) return null;
         path = result.filePath;
      }
      keepPrivate(path, "project");
      return writeProject(path, session);
   };
   /** History is a convenience: a failed write must never fail the open that caused it. */
   const remember = (path: string, source: MediaSource, kind: "video" | "project") => {
      void recent.add({ path: resolve(path), name: basename(path), directory: dirname(resolve(path)), duration: source.duration, kind }).catch(() => undefined);
   };
   // Warm one neighbor at a time, next first, so these reads do not slow seeks on the open video.
   let warming = new AbortController();
   const warmNeighbors = (neighbors: FolderNeighbors) => {
      warming.abort();
      const controller = new AbortController();
      warming = controller;
      void (async () => {
         for (const file of [neighbors.next, neighbors.previous]) {
            if (!file || controller.signal.aborted) continue;
            try {
               const source = await sourceProbe.warm(file.path, controller.signal);
               await thumbnails.get(source, controller.signal);
            } catch {
               /* A neighbor that can't be read just opens the slow way, with its own error. */
            }
         }
      })();
   };
   if (testing) Object.defineProperty(globalThis, "attacutTestIpc", { value: testing });
   function handle<K extends keyof IpcCalls>(channel: K, action: (value: IpcRequest<K>) => IpcCalls[K]["response"] | Promise<IpcCalls[K]["response"]>): void {
      ipcMain.handle(channel, async (event, value: unknown): Promise<IpcResult<IpcCalls[K]["response"]>> => {
         const started = performance.now();
         try {
            if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error("Invalid application request.");
            const request = ipcRequestSchemas[channel].parse(value) as IpcRequest<K>;
            const opening = channel === "source:open" || channel === "project:open" || channel === "source:close";
            const sequence = opening ? ++openSequence : null;
            if (opening) sourceSession.cancelOpening();
            const run = () => {
               if (sequence !== null && sequence !== openSequence) throw new Error("Cancelled");
               return action(request);
            };
            const result = await (testing ? testing.invoke(channel, run) : run());
            recordDiagnostic(channel, performance.now() - started);
            return { ok: true, value: result };
         } catch (error) {
            const opening = channel === "project:open" ? value : channel === "source:open" ? (value as { path?: unknown } | null)?.path : null;
            const failure = appFailure(error, typeof opening === "string" ? { opening } : {});
            recordDiagnostic(channel, performance.now() - started, failure.code);
            // Cancellations are routine: every new open cancels the one before it.
            if (failure.code !== "cancelled") log(`${channel} failed (${failure.code}): ${failure.detail}`, failure.code === "unknown" ? "error" : "warn");
            return { ok: false, error: failure };
         }
      });
   }
   handle("app:bootstrap", () => {
      const initialFile = takeInitialFile();
      return {
         warning: storage.warning,
         preferences: storage.preferences,
         session: storage.session,
         platform: process.platform,
         version: app.getVersion(),
         initialFile,
      };
   });
   handle("update:check", async () => {
      if (!isPackagedApp()) return null;
      const update = await fetchAvailableUpdate(app.getVersion(), (url, init) => net.fetch(url, init), updateEndpoints().releases);
      return update ? updates.offer(update) : null;
   });
   handle("update:download", async (value) => updates.downloadPortable(value));
   handle("update:restart", () => {
      if (!updates.isReady) throw new Error("The update is not ready yet.");
      onRestartToUpdate();
   });
   handle("update:cancel-restart", () => onCancelUpdateRestart());
   handle("update:outcome", () => takeUpdateOutcome());
   handle("source:choose", async () => {
      const result = await dialog.showOpenDialog(window, {
         title: "Open video or project",
         properties: ["openFile"],
         filters: [
            { name: "Videos and AttaCut projects", extensions: [...videoExtensions, ...projectExtensions] },
            { name: "Video", extensions: videoExtensions },
            { name: "AttaCut project", extensions: projectExtensions },
            { name: "All files", extensions: ["*"] },
         ],
      });
      return result.filePaths[0] ?? null;
   });
   handle("source:open", async ({ path, remember: listed }) => {
      const source = await sourceSession.open(path);
      log(`source: opened ${describeSource(source)}`);
      forgetSourceWork();
      if (listed) remember(source.path, source, "video");
      return source;
   });
   handle("source:neighbors", async ({ path, warm }) => {
      const neighbors = await folderNeighbors(path);
      if (warm) warmNeighbors(neighbors);
      return neighbors;
   });
   handle("source:thumbnail", async ({ path, time, make }) => {
      const known = await thumbnails.cached(path, time);
      if (known || time > 0) return known;
      const current = sourceSession.current;
      if (current && samePath(current.path, path)) return thumbnails.get(current, sourceSession.signal);
      return make ? thumbnails.peek(path).catch(() => null) : null;
   });
   // Made from the source as it was probed, so opening the next video can't pull it away.
   handle("source:keep-still", ({ sourceId, time }) => {
      void thumbnails.keep(getSource(sourceId), time).catch(() => undefined);
   });
   handle("project:peek", async (path) => {
      const { session } = await readProject(path);
      return { path: session.path, clips: session.clips, selectedId: session.selectedId, duration: session.duration ?? null };
   });
   handle("project:open", async (path) => {
      const sequence = openSequence;
      const ensureCurrent = () => {
         if (sequence !== openSequence) throw new Error("Cancelled");
      };
      keepPrivate(path, "project");
      const project = await readProject(path);
      ensureCurrent();
      let sourcePath: string | undefined;
      let changed = false;
      for (const candidate of projectSourcePaths(path, project)) {
         const info = await statOrNull(candidate);
         if (!info) continue;
         if (info.isFile() && info.size === project.session.size && info.mtimeMs === project.session.modified) {
            sourcePath = candidate;
            break;
         }
         changed = true;
      }
      if (!sourcePath) {
         ensureCurrent();
         const { response } = await dialog.showMessageBox(window, {
            type: "question",
            message: changed ? "The original video has changed." : "The original video couldn't be found.",
            detail: `Locate "${basename(project.session.path)}" to restore the saved clips.`,
            buttons: ["Locate video", "Cancel"],
            defaultId: 0,
            cancelId: 1,
         });
         ensureCurrent();
         if (response !== 0) return null;
         const result = await dialog.showOpenDialog(window, {
            title: "Locate original video",
            properties: ["openFile"],
            filters: [
               { name: "Video", extensions: videoExtensions },
               { name: "All files", extensions: ["*"] },
            ],
         });
         ensureCurrent();
         if (result.canceled || !result.filePaths[0]) return null;
         sourcePath = result.filePaths[0];
      }
      const saved = project.session;
      const info = await stat(sourcePath);
      validateProjectSource(saved, { size: info.size, modified: info.mtimeMs });
      ensureCurrent();
      const source = await sourceSession.open(sourcePath, async (media) => {
         validateProjectSource(saved, media);
         await updateProjectSource(path, project, media.path);
      });
      forgetSourceWork();
      remember(path, source, "project");
      const view = recent.projectView(path) ?? saved.view;
      return { source, session: { ...saved, ...(view ? { view } : {}), path: source.path, project: { path: resolve(path), savedClips: saved.clips } } };
   });
   handle("project:save", async ({ session, saveAs }) => {
      const saved = await saveProject(session, saveAs);
      const source = sourceSession.current;
      if (saved?.project && source) remember(saved.project.path, source, "project");
      return saved;
   });
   handle("recent:list", () => recent.entries());
   handle("recent:remove", (path) => recent.remove(path));
   handle("recent:clear", () => recent.clear());
   handle("recent:session", (path) => recent.session(path));
   handle("project:confirm", confirmProject);
   handle("source:locate", async (sourceId) => {
      const source = getSource(sourceId);
      const result = await dialog.showOpenDialog(window, {
         title: `Locate "${source.name}"`,
         defaultPath: source.directory,
         properties: ["openFile"],
         filters: [
            { name: "Video", extensions: [source.extension.slice(1)] },
            { name: "All files", extensions: ["*"] },
         ],
      });
      if (result.canceled || !result.filePaths[0]) return null;
      const status = await sourceSession.locate(sourceId, result.filePaths[0]);
      remember(status.path, source, "video");
      return status;
   });
   handle("source:close", () => {
      sourceSession.close();
      forgetSourceWork();
   });
   handle("directory:choose", async (current) => {
      const result = await dialog.showOpenDialog(window, {
         properties: ["openDirectory", "createDirectory"],
         ...(current ? { defaultPath: current } : {}),
      });
      return result.filePaths[0] ?? null;
   });
   handle("source:frames", (id) => sourceSession.frames(id));
   handle("source:scenes", ({ sourceId, requestId, threshold }) => sourceSession.autoDetectCuts(sourceId, requestId, threshold));
   handle("source:ranges", ({ sourceId, requestId, detection }) => sourceSession.detectRanges(sourceId, requestId, detection));
   handle("source:cancel-detection", (requestId) => sourceSession.cancelDetection(requestId));
   handle("source:end-card", (id) => sourceSession.endCard(id));
   handle("end-cards:folder", (path) => folderVideos(dirname(path)));
   handle("end-cards:check", ({ path, skipCut }) => endCards.check(path, skipCut));
   handle("end-cards:stills", (id) => endCards.stills(id));
   handle("end-cards:plan", ({ ids, open, pattern }) => endCards.plan(ids, { path: getSource(open.sourceId).path, request: open, pattern }));
   handle("end-cards:cut", ({ id, approval }) => {
      if (exportsService.running) throw new Error("An export is already running.");
      return endCards.start(id, approval);
   });
   handle("end-cards:clear", () => endCards.clear());
   handle("clipboard:write", (text) => clipboard.writeText(text));
   handle("audio:scrub", (request) => {
      const source = sourceWithAudio(request.sourceId, request.streamIndices);
      return sourceSession.scrubAudio(source.id, request.streamIndices, request.time);
   });
   handle("audio:cancel", () => sourceSession.cancelScrub());
   handle("waveform:start", (request) => {
      const source = sourceWithAudio(request.sourceId, request.streamIndices);
      return sourceSession.startWaveform(source.id, request.requestId, request.streamIndices, (chunk) => {
         if (!window.isDestroyed()) window.webContents.send(IpcEvents.waveformChunk, { ...chunk, sourceId: source.id, requestId: request.requestId });
      });
   });
   handle("waveform:cancel", (request) => sourceSession.cancelWaveform(request.requestId));
   handle("export:cancel-analysis", () => exportsService.cancelAnalysis());
   handle("state:flush", async (snapshot) => {
      let resolveClose!: (proceed: boolean) => void;
      closingSnapshot = new Promise((resolve) => {
         resolveClose = resolve;
      });
      const finish = (proceed: boolean) => {
         if (!proceed) closingSnapshot = null;
         resolveClose(proceed);
         onFlushed(proceed);
      };
      try {
         if (snapshot.cancelClose) {
            finish(false);
            return;
         }
         if (snapshot.closing && snapshot.session && projectHasChanges(snapshot.session)) {
            const decision = await confirmProject(snapshot.session);
            if (decision === "cancel") {
               finish(false);
               return;
            }
            if (decision === "save") {
               const saved = await saveProject(snapshot.session, false);
               if (!saved) {
                  finish(false);
                  return;
               }
               snapshot.session = saved;
            } else {
               snapshot.session = discardProjectChanges(snapshot.session);
            }
         }
         storage.preferences = snapshot.preferences;
         storage.session = snapshot.session;
         if (snapshot.session) void recent.keep(snapshot.session).catch(() => undefined);
         await Promise.all([storage.save(), recent.flush().catch(() => undefined)]);
         finish(true);
      } catch (error) {
         finish(false);
         throw error;
      }
   });
   handle("frame:export", async (request) => {
      const path = await exportFrame(getSource(request.sourceId), request, sourceSession.signal);
      keepPrivate(path, "frame");
      frameOutputs.add(path);
      return path;
   });
   handle("frame:copy", async ({ sourceId, time }) => {
      const png = await frameImage(getSource(sourceId), time, sourceSession.signal);
      await clipboard.write([new ClipboardItem({ "image/png": new Blob([new Uint8Array(png)], { type: "image/png" }) })]);
   });
   handle("preferences:save", async (value) => {
      if (closingSnapshot && (await closingSnapshot)) return;
      storage.preferences = value;
      await storage.save();
   });
   handle("session:save", async (value) => {
      if (closingSnapshot && (await closingSnapshot)) return;
      storage.session = value;
      // Cuts are history: a failed write here must never fail the save that keeps the session.
      await Promise.all([storage.save(), recent.keep(value).catch(() => undefined)]);
   });
   handle("app:factory-reset", async () => {
      await storage.reset();
      await recent.clear();
      await thumbnails.clear();
      await currentAppLog()?.clear();
   });
   handle("window:title", (title) => window.setTitle(title));
   handle("export:plan", async (request) => {
      const result = await exportsService.plan(getSource(request.sourceId), request);
      recordAssessment(request.sourceId, result.items);
      return result;
   });
   handle("export:check-destinations", (request) => exportsService.checkDestinations(getSource(request.sourceId), request));
   handle("export:analyze", async (request) => {
      const result = await exportsService.inspect(getSource(request.sourceId), request);
      recordAssessment(request.sourceId, result);
      return result;
   });
   handle("export:prepare", (request) => {
      if (request) return exportsService.prepare(getSource(request.sourceId), request);
      exportsService.discardEarly();
   });
   handle("export:start", (request) => {
      if (endCards.running) throw new Error("An export is already running.");
      return exportsService.start(request.id, request.approval);
   });
   handle("export:cancel", () => {
      exportsService.cancel();
      endCards.cancel();
   });
   handle("export:retry", (value) => {
      if (exportsService.running || endCards.running) throw new Error("This export cannot be retried now.");
      return endCards.current?.id === value ? endCards.retry() : exportsService.retry(value);
   });
   handle("export:recovered", async () => {
      const recovered = await takeRecoveredExports();
      for (const item of recovered) recoveredOutputs.add(item.path);
      return recovered;
   });
   const completedOutput = (path: string) =>
      [exportsService.current, endCards.current].some((job) => job?.items.some((item) => item.outputPath === path && item.status === "completed"));
   handle("output:open", async (path) => {
      if (!completedOutput(path)) throw new Error("Exported file not found.");
      const failure = await shell.openPath(path);
      if (failure) throw new Error(failure);
   });
   handle("output:reveal", (path) => {
      if (!frameOutputs.has(path) && !recoveredOutputs.has(path) && updates.downloadedPath !== path && !completedOutput(path))
         throw new Error("Output not found.");
      shell.showItemInFolder(path);
   });
   handle("source:reveal", () => {
      const current = sourceSession.current;
      if (!current) throw new Error("No video is open.");
      shell.showItemInFolder(current.path);
   });
   // The renderer only ever opens links to project-owned sites; the allowlist keeps a
   // compromised page from reaching shell.openExternal with arbitrary targets.
   const externalHosts = new Set(["github.com", "noomstuff.com"]);
   handle("open:external", (value) => {
      const url = new URL(value);
      if (url.protocol !== "https:" || !externalHosts.has(url.hostname)) throw new Error("That link cannot be opened.");
      return shell.openExternal(url.href);
   });
   handle("notices:open", async () => {
      const path = isPackagedApp() ? join(process.resourcesPath, "THIRD_PARTY_NOTICES.md") : resolve(currentDirectory, "../../THIRD_PARTY_NOTICES.md");
      if (!existsSync(path)) throw new Error("The third-party notices file is missing from this installation.");
      const failure = await shell.openPath(path);
      if (failure) throw new Error(failure);
   });
   const mediaTools = async () =>
      mediaCore.call<{ engine: string; libav: string }>("version", {}).then(
         (version) => ({ engine: `attacut-media ${version.engine}, FFmpeg ${version.libav}` }),
         () => ({ engine: "Unavailable" })
      );
   const writeLogArchive = async (destination: string) => {
      for (const file of recent.files) keepPrivate(file.path, file.kind === "project" ? "project" : "video");
      if (storage.session?.path) keepPrivate(storage.session.path, "video");
      if (storage.session?.project?.path) keepPrivate(storage.session.project.path, "project");
      for (const item of exportsService.current?.items ?? []) keepPrivate(item.outputPath, "export");
      const tools = await mediaTools();
      const archive = await logArchive((sessions) => ({
         ...diagnosticReport(app.getVersion(), tools, sourceSession.current, exportsService.current),
         host: { ...systemDetails(sessions), packaged: isPackagedApp() },
      }));
      // The archive never replaces the open video, even when the user picks its name.
      await protectDiagnosticDestination(destination, [sourceSession.current]);
      await writeFile(destination, archive);
   };
   handle("logs:export", async () => {
      const result = await dialog.showSaveDialog(window, {
         title: "Export logs",
         defaultPath: join(app.getPath("downloads"), logArchiveName(new Date())),
         filters: [{ name: "ZIP archive", extensions: ["zip"] }],
      });
      if (result.canceled || !result.filePath) return null;
      await writeLogArchive(result.filePath);
      shell.showItemInFolder(result.filePath);
      return result.filePath;
   });
   handle("logs:report", async () => {
      const directory = app.getPath("downloads");
      const path = join(directory, logArchiveName(new Date()));
      await mkdir(directory, { recursive: true });
      await writeLogArchive(path);
      shell.showItemInFolder(path);
      await shell.openExternal(bugReportUrl({ version: app.getVersion(), system: systemDescription(), archive: basename(path) }));
      return path;
   });
   handle("logs:renderer-error", (report) => {
      log(`renderer ${report.kind}: ${report.message}${report.stack ? `\n${report.stack}` : ""}${report.source ? `\n${report.source}` : ""}`, "error");
   });
   handle("diagnostics:export", async () => {
      const initialSource = sourceSession.current;
      const result = await dialog.showSaveDialog(window, {
         title: "Save diagnostics",
         defaultPath: join(app.getPath("downloads"), "AttaCut-diagnostics.json"),
         filters: [{ name: "Diagnostic report", extensions: ["json"] }],
      });
      if (result.canceled || !result.filePath) return false;
      const destination = result.filePath;
      const protectedSources = new Set([initialSource, sourceSession.current]);
      await protectDiagnosticDestination(destination, protectedSources);
      const report = diagnosticReport(app.getVersion(), await mediaTools(), sourceSession.current, exportsService.current);
      await withTemporaryOutput(dirname(destination), ".attacut-diagnostics-", async (directory) => {
         const temporary = join(directory, "report.json");
         await writeFile(temporary, JSON.stringify(report, null, 2));
         protectedSources.add(sourceSession.current);
         await protectDiagnosticDestination(destination, protectedSources);
         await publishOutput(temporary, destination, true);
      });
      return true;
   });
}
