import { app, BrowserWindow, dialog, ipcMain, net, protocol, session, shell } from "electron";
import { basename, join, resolve } from "node:path";
import { mkdir, rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { pathToFileURL, fileURLToPath } from "node:url";
import { SourceSession } from "./source-session.ts";
import { SourceProbe } from "./source-probe";
import { pruneCache } from "./media/cache.ts";
import { configureIndexCache } from "./media/probe.ts";
import { endCardRules } from "./media/end-card";
import { mediaCore } from "./media/core.ts";
import { ExportService } from "./exports.ts";
import { EndCards } from "./end-cards";
import { EndCardStarts } from "./end-card-starts";
import { Storage } from "./storage.ts";
import { isProjectPath } from "../shared/project";
import { SnapshotStore } from "./media/snapshot.ts";
import { configureTrash } from "./media/trash.ts";
import { configureWorkJournal, WorkJournal } from "./media/work-journal.ts";
import { windowsShell } from "./windows-shell.ts";
import { IpcEvents } from "../shared/ipc.ts";
import { installMenu } from "./menu.ts";
import { RecentFiles } from "./recent.ts";
import { Thumbnails } from "./thumbnails.ts";
import { windowIcon, modelId, registerWindowsIdentity, isPackagedApp } from "./identity.ts";
import { fadeForExit, launcherPath, releaseSplash } from "./splash.ts";
import { registerIpc } from "./ipc.ts";
import { fileArgument } from "./launch-file";
import { IpcTestAdapter } from "./ipc-test-adapter";
import { UpdateManager } from "./update-manager.ts";
import { createUpdateLog } from "./update-log.ts";
import { clearInstallRecord, takeInstallOutcome, writeInstallRecord } from "./update-install-record.ts";
import type { AvailableUpdate } from "../shared/types";
import type { ExportJob } from "../shared/export";
import { errorText, log, startAppLog } from "./app-log.ts";
import { systemDescription } from "./log-archive.ts";

const currentDirectory = fileURLToPath(new URL(".", import.meta.url));
if (process.env["ATTACUT_USER_DATA"]) app.setPath("userData", process.env["ATTACUT_USER_DATA"]);
const appLog = startAppLog({ directory: join(app.getPath("userData"), "logs"), version: app.getVersion() });
// Observes without replacing Electron's own handling, which shows the error and may exit.
process.on("uncaughtExceptionMonitor", (error, origin) => appLog.crashed(`${origin}: ${errorText(error)}`));
// Electron only warns about these in the main process; keep them in the log instead.
process.on("unhandledRejection", (reason) => log(`unhandled rejection: ${errorText(reason)}`, "error"));
const ownsInstance = app.requestSingleInstanceLock();
const sourceProbe = new SourceProbe();
app.on("before-quit", () => {
   sourceProbe.cancelPrefetch();
   windowsShell.dispose();
});
let appWindow: BrowserWindow | null = null;
let rendererReady = false;
let pendingFile = process.env["ATTACUT_OPEN_FILE"] ?? fileArgument(process.argv.slice(1));
const receiveFile = (path: string | null) => {
   if (appWindow && !appWindow.isDestroyed() && process.env["ATTACUT_HIDDEN"] !== "1") {
      if (appWindow.isMinimized()) appWindow.restore();
      appWindow.show();
      // Windows can deny focus after the shell hands off a file, so raise the window explicitly.
      if (process.platform === "win32") appWindow.moveTop();
      appWindow.focus();
      appWindow.webContents.focus();
   }
   if (path && rendererReady && appWindow && !appWindow.isDestroyed()) appWindow.webContents.send(IpcEvents.openFile, path);
   else if (path) {
      pendingFile = path;
      if (!isProjectPath(path)) void sourceProbe.prefetch(path).catch(() => undefined);
   }
};
app.on("second-instance", (_event, args, workingDirectory) => receiveFile(fileArgument(args.slice(1), workingDirectory)));
app.on("open-file", (event, path) => {
   event.preventDefault();
   receiveFile(path);
});
app.setName("AttaCut");
if (process.platform === "linux") app.setDesktopName("attacut.desktop");
if (process.platform === "win32") app.setAppUserModelId(modelId());
app.commandLine.appendSwitch("enable-blink-features", "AudioVideoTracks");
if (process.platform === "win32") {
   // Independent Windows video overlays can keep stale geometry after fullscreen or occlusion
   // changes, so video stays in Chromium's compositor.
   app.commandLine.appendSwitch("disable_direct_composition_video_overlays", "1");
   app.commandLine.appendSwitch("disable_direct_composition_sw_video_overlays", "1");
}
protocol.registerSchemesAsPrivileged([
   { scheme: "media", privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, corsEnabled: true } },
   { scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);
async function start(): Promise<void> {
   // Start the read now so it overlaps app and window startup. Storage-backed IPC waits for it.
   const storage = new Storage(app.getPath("userData"));
   const storageReady = storage.load();
   const recent = new RecentFiles(app.getPath("userData"));
   const recentReady = recent.load();
   const prefetchStartup = () => {
      const path = pendingFile || (storage.preferences.resume ? storage.session?.path : null);
      if (path && !isProjectPath(path)) void sourceProbe.prefetch(path).catch(() => undefined);
   };
   mediaCore.warm();
   if (pendingFile) prefetchStartup();
   else void storageReady.then(prefetchStartup).catch(() => undefined);
   await app.whenReady();
   void appLog
      .begin()
      .then((previous) => {
         log(`session: AttaCut ${app.getVersion()} on ${systemDescription()}, Electron ${process.versions.electron}${isPackagedApp() ? "" : ", development"}`);
         if (previous && !previous.clean)
            log(
               `session: the previous run (${previous.version}, started ${new Date(previous.startedAt).toISOString()}) did not close cleanly${previous.crash ? `: ${previous.crash}` : ""}`,
               "warn"
            );
      })
      .catch(() => undefined);
   app.on("will-quit", () => appLog.end());
   const icon = windowIcon();
   const backgroundLinuxTest = process.platform === "linux" && process.env["ATTACUT_TESTING"] === "1" && process.env["ATTACUT_HIDDEN"] === "1";
   const window = new BrowserWindow({
      width: 1360,
      height: 880,
      minWidth: 800,
      minHeight: 560,
      show: false,
      ...(backgroundLinuxTest ? { focusable: false, skipTaskbar: true } : {}),
      backgroundColor: "#121619",
      title: "AttaCut",
      ...(icon ? { icon } : {}),
      titleBarStyle: process.platform === "linux" ? "default" : process.platform === "darwin" ? "hiddenInset" : "hidden",
      webPreferences: {
         preload: join(currentDirectory, "../preload/index.cjs"),
         sandbox: true,
         contextIsolation: true,
         nodeIntegration: false,
         // Hidden test windows must still decode video and run animation callbacks.
         ...(process.env["ATTACUT_TESTING"] === "1" && process.env["ATTACUT_HIDDEN"] === "1" ? { backgroundThrottling: false } : {}),
      },
   });
   appWindow = window;
   // The test harness maps an inactive window for compositing. Hiding it again stops Linux screenshot capture and OffscreenCanvas presentation under Xvfb.
   const testing = !isPackagedApp() && process.env["ATTACUT_TESTING"] === "1" ? new IpcTestAdapter() : null;
   let onExportProgress: ((job: ExportJob) => void) | null = null;
   const reportJob = (job: ExportJob) => {
      if (!window.isDestroyed()) window.webContents.send(IpcEvents.jobProgress, job);
      onExportProgress?.(job);
   };
   const exportsService = new ExportService(
      reportJob,
      testing ? (signal) => testing.invoke("test:export-item", () => undefined, signal) : undefined,
      (source) => sourceSession.retainMedia(source)
   );
   const endCards = new EndCards(
      sourceProbe,
      new EndCardStarts(join(app.getPath("userData"), "end-cards.json"), endCardRules),
      () => storage.preferences,
      reportJob
   );
   const exporting = () => exportsService.running || endCards.running;
   const cancelExports = () => {
      exportsService.cancel();
      endCards.cancel();
   };
   const exportsIdle = () => Promise.all([exportsService.waitForIdle(), endCards.waitForIdle()]);
   // Test runs must not fill the real Recycle Bin, so their replaced files land in the profile.
   const testTrash = process.env["ATTACUT_TEST_TRASH"];
   const copies = resolve(app.getPath("userData"), "test-videos");
   configureTrash(
      testing
         ? {
              move: async (path) => {
                 const bin = resolve(app.getPath("userData"), "test-trash");
                 await mkdir(bin, { recursive: true });
                 await rename(path, join(bin, `${randomUUID()}-${basename(path)}`));
              },
              support: async (path) => (testTrash && !path.startsWith(copies) ? "removable" : "yes"),
              ...(testTrash === "copied" ? { copies } : {}),
           }
         : {
              move: (path) => shell.trashItem(path),
              copies: app.getPath("videos"),
              ...(process.platform === "win32" ? { support: (path: string, size: number) => windowsShell.trashSupport(path, size) } : {}),
           }
   );
   if (process.platform === "win32" && icon) {
      // Taskbar relaunches must show the splash too, so they go through the launcher.
      window.setAppDetails({
         appId: modelId(),
         appIconPath: icon,
         appIconIndex: 0,
         relaunchDisplayName: "AttaCut",
         relaunchCommand: isPackagedApp() ? `"${launcherPath()}"` : `"${process.execPath}" "${app.getAppPath()}"`,
      });
   }
   window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
   window.webContents.on("will-navigate", (event) => event.preventDefault());
   // ready-to-show fires while the page is still an empty root, so show on the renderer's first
   // UI frame instead. The timer covers a renderer that never reports in.
   let presented = false;
   const presentWindow = () => {
      if (presented) return;
      presented = true;
      if (process.env["ATTACUT_HIDDEN"] !== "1") {
         if (process.env["ATTACUT_TESTING"] === "1" && process.env["ATTACUT_TEST_INACTIVE"] === "1") window.showInactive();
         else {
            window.show();
            if (process.platform === "win32") window.moveTop();
            window.focus();
            window.webContents.focus();
         }
      }
      registerWindowsIdentity();
      releaseSplash();
   };
   ipcMain.on(IpcEvents.rendererReady, (event) => {
      if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) return;
      presentWindow();
      window.webContents.send(IpcEvents.windowMaximized, window.isMaximized());
   });
   setTimeout(() => {
      if (!window.isDestroyed()) presentWindow();
   }, 2500);
   await storageReady;
   const waveformFolder = resolve(app.getPath("userData"), "waveforms");
   void pruneCache(waveformFolder);
   configureIndexCache(waveformFolder);
   // Version 0.46 and earlier kept converted previews here; the player no longer needs them.
   void rm(resolve(app.getPath("userData"), "previews"), { recursive: true, force: true }).catch(() => undefined);
   const thumbnails = new Thumbnails(resolve(app.getPath("userData"), "thumbnails"));
   void thumbnails.prune().catch(() => undefined);
   const snapshots = new SnapshotStore(resolve(app.getPath("userData"), "snapshots"));
   void snapshots.sweep();
   const journal = new WorkJournal(resolve(app.getPath("userData"), "work-journal.json"));
   configureWorkJournal(journal);
   const recovery = journal.recover().catch(() => []);
   let recoveryTaken = false;
   const sourceSession = new SourceSession(waveformFolder, sourceProbe, {
      snapshots,
      onStatus: (status) => {
         if (!window.isDestroyed()) window.webContents.send(IpcEvents.sourceFile, status);
      },
   });
   // Renderer permissions are denied by default. Only fullscreen is allowed.
   session.defaultSession.setPermissionRequestHandler((contents, permission, callback) =>
      callback(contents === window.webContents && permission === "fullscreen")
   );
   session.defaultSession.setPermissionCheckHandler((contents, permission) => contents === window.webContents && permission === "fullscreen");
   // The renderer owns fullscreen state for its custom player overlay; native exits
   // (macOS Escape, system gestures) are pushed back so the overlay follows along.
   const notifyFullscreen = (value: boolean) => {
      if (!window.isDestroyed()) window.webContents.send(IpcEvents.windowFullscreen, value);
   };
   window.on("enter-full-screen", () => notifyFullscreen(true));
   window.on("leave-full-screen", () => notifyFullscreen(false));
   const notifyMaximized = (value: boolean) => {
      if (!window.isDestroyed()) window.webContents.send(IpcEvents.windowMaximized, value);
   };
   window.on("maximize", () => notifyMaximized(true));
   window.on("unmaximize", () => notifyMaximized(false));
   protocol.handle("media", (request) => sourceSession.serve(new URL(request.url), request.signal));
   protocol.handle("app", (request) => {
      const pathname = decodeURIComponent(new URL(request.url).pathname);
      const root = resolve(currentDirectory, "../renderer");
      const target = resolve(root, `.${pathname === "/" ? "/index.html" : pathname}`);
      if (!target.startsWith(`${root}${process.platform === "win32" ? "\\" : "/"}`)) return new Response("Not found", { status: 404 });
      return net.fetch(pathToFileURL(target).toString());
   });
   let confirmedClose = false;
   let quittingForUpdate = false;
   let closing = false;
   let resolveFlush: ((proceed: boolean) => void) | null = null;
   let rejectFlush: ((error: Error) => void) | null = null;
   let flushTimer: ReturnType<typeof setTimeout> | null = null;
   const disarmFlush = () => {
      if (flushTimer) clearTimeout(flushTimer);
      flushTimer = null;
   };
   // A save dialog can stay open indefinitely, so the timer only guards delivery of the flush request.
   const failFlush = () => {
      disarmFlush();
      const reject = rejectFlush;
      resolveFlush = null;
      rejectFlush = null;
      reject?.(new Error("The editor did not finish saving. Try closing again."));
   };
   ipcMain.on(IpcEvents.flushStarted, (event) => {
      if (event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame && flushTimer) {
         disarmFlush();
      }
   });
   window.webContents.on("render-process-gone", failFlush);
   window.webContents.on("render-process-gone", (_event, details) => log(`renderer: gone (${details.reason}, exit code ${details.exitCode})`, "error"));
   window.webContents.on("destroyed", failFlush);
   /** Resolves false when the editor cancels, for example from its unsaved-project prompt. */
   const flushRenderer = (): Promise<boolean> => {
      if (!rendererReady || window.webContents.isDestroyed()) return Promise.resolve(true);
      return new Promise<boolean>((resolve, reject) => {
         flushTimer = setTimeout(failFlush, 10000);
         resolveFlush = (proceed) => {
            disarmFlush();
            resolveFlush = null;
            rejectFlush = null;
            resolve(proceed);
         };
         rejectFlush = reject;
         window.webContents.send(IpcEvents.flush);
      });
   };
   /** Stop helper processes, bounded so a stuck child cannot hold the app open. */
   const teardown = (limit: number) => {
      sourceProbe.cancelPrefetch();
      sourceSession.dispose();
      exportsService.cancelPlanning();
      endCards.clear();
      cancelExports();
      // Killed children get a bounded window for their cleanup handlers, so temporary
      // export folders are removed instead of stranded beside the user's output.
      return Promise.race([Promise.all([exportsIdle(), sourceSession.waitForWaveformIdle()]), new Promise((resolve) => setTimeout(resolve, limit))]).catch(
         () => undefined
      );
   };
   window.on("close", (event) => {
      if (confirmedClose) return;
      event.preventDefault();
      if (closing) return;
      closing = true;
      void (async () => {
         if (exporting()) {
            const { response } = await dialog.showMessageBox(window, {
               type: "question",
               message: "Cancel the unfinished export and close?",
               detail: "Finished files will be kept.",
               buttons: ["Keep exporting", "Cancel and close"],
               defaultId: 0,
               cancelId: 0,
            });
            if (response !== 1) return;
         }
         // The renderer may still ask about an unsaved project, so it stays visible until then.
         if (!(await flushRenderer())) return;
         if (exporting()) {
            await fadeForExit(window);
            cancelExports();
            await exportsIdle();
         }
         await storage.flush();
         confirmedClose = true;
         window.close();
      })()
         .catch((error: unknown) => {
            dialog.showErrorBox("Could not save before closing", error instanceof Error ? error.message : String(error));
         })
         .finally(() => {
            closing = false;
         });
   });
   app.on("window-all-closed", () => {
      // An update restart already tore everything down before handing over to the installer.
      if (quittingForUpdate) return;
      void teardown(15_000).finally(() => app.quit());
   });
   await recentReady;
   const clearRecent = () => void recent.clear().catch(() => undefined);
   installMenu(window, recent.files, clearRecent);
   // Linux uses the in-app menus; the native frame must not add a second menu bar.
   if (process.platform === "linux") window.removeMenu();
   recent.onChange((files) => {
      if (process.platform !== "linux") installMenu(window, files, clearRecent);
      if (!window.isDestroyed()) window.webContents.send(IpcEvents.recentChanged);
      if (process.platform !== "linux") {
         app.clearRecentDocuments();
         for (const file of [...files].reverse()) app.addRecentDocument(file.path);
      }
   });
   const updateLog = createUpdateLog(app.getPath("logs"));
   const updates = new UpdateManager(
      (status) => {
         if (!window.isDestroyed()) window.webContents.send(IpcEvents.updateStatus, status);
      },
      (message) => updateLog.info(message)
   );
   const userData = app.getPath("userData");
   // A launch that still runs the version which started an install means it did not apply.
   const installOutcome = takeInstallOutcome(userData, app.getVersion())
      .then((outcome): AvailableUpdate | null => {
         if (!outcome) return null;
         updateLog.info(
            outcome.applied ? `Started after installing ${outcome.targetVersion}` : `${outcome.targetVersion} did not apply; still ${app.getVersion()}`
         );
         if (outcome.applied) return null;
         const version = outcome.targetVersion;
         return {
            version,
            name: `AttaCut ${version}`,
            url: `https://github.com/NoomStuff/AttaCut/releases/tag/v${version}`,
            mode: "releases",
            notApplied: true,
         };
      })
      .catch(() => null);
   let outcomeTaken = false;
   let restart: { cancel: () => void } | null = null;
   const exportPercent = (job: ExportJob | null) => {
      if (!job?.items.length) return null;
      const weight = (item: ExportJob["items"][number]) => item.duration ?? 1;
      const finished = (item: ExportJob["items"][number]) => ["completed", "failed", "cancelled"].includes(item.status);
      const done = job.items.reduce((sum, item) => sum + weight(item) * (finished(item) ? 1 : item.progress), 0);
      return Math.round((done / job.items.reduce((sum, item) => sum + weight(item), 0)) * 100);
   };
   /**
    * Restart to update waits for a running export instead of asking to cancel it. Teardown
    * finishes before quitAndInstall, so the installer never waits on a shutting-down process.
    */
   const restartToUpdate = () => {
      const target = updates.readyUpdate;
      if (restart || !target) return;
      const clicked = Date.now();
      let cancelled = false;
      let wake = () => {};
      restart = {
         cancel: () => {
            cancelled = true;
            wake();
         },
      };
      const installing = (percent: number | null, waitingFor?: "export") =>
         updates.emit({ phase: "installing", version: target.version, percent, ...(waitingFor ? { waitingFor } : {}) });
      const ready = () => updates.emit({ phase: "ready", version: target.version, percent: 100 });
      let handedOver = false;
      void (async () => {
         onExportProgress = (job) => {
            if (job.running) installing(exportPercent(job), "export");
         };
         while (exporting() && !cancelled) {
            installing(exportPercent(endCards.running ? endCards.current : exportsService.current), "export");
            await Promise.race([
               exportsIdle(),
               new Promise<void>((resolve) => {
                  wake = resolve;
               }),
            ]);
         }
         onExportProgress = null;
         if (cancelled) return ready();
         installing(null);
         if (!(await flushRenderer())) return ready();
         await storage.flush();
         confirmedClose = true;
         quittingForUpdate = true;
         handedOver = true;
         // The editor state is saved. window-all-closed skips its quit while quittingForUpdate is set.
         window.close();
         await teardown(5_000);
         await writeInstallRecord(userData, { fromVersion: app.getVersion(), targetVersion: target.version });
         updateLog.info(`Handing over to the installer ${Date.now() - clicked}ms after Restart to update`);
         updates.install();
         // If the installer did not start, still quit. The install record makes the next launch report that the update did not apply.
         setTimeout(() => app.quit(), 10_000).unref();
      })()
         .catch(async (error: unknown) => {
            updateLog.error(error);
            log(`update: restart to update failed: ${errorText(error)}`, "error");
            onExportProgress = null;
            if (handedOver) return app.quit();
            await clearInstallRecord(userData).catch(() => undefined);
            updates.emit({
               phase: "error",
               version: target.version,
               percent: null,
               message: "Could not restart to update. Open the release to update manually.",
            });
         })
         .finally(() => {
            restart = null;
         });
   };
   registerIpc({
      testing,
      updates,
      window,
      storage,
      recent,
      sourceSession,
      sourceProbe,
      thumbnails,
      exportsService,
      endCards,
      takeInitialFile: () => {
         rendererReady = true;
         const file = pendingFile;
         pendingFile = null;
         return file;
      },
      onFlushed: (proceed = true) => {
         resolveFlush?.(proceed);
      },
      onRestartToUpdate: restartToUpdate,
      onCancelUpdateRestart: () => restart?.cancel(),
      takeUpdateOutcome: async () => {
         const outcome = await installOutcome;
         if (outcomeTaken) return null;
         outcomeTaken = true;
         return outcome;
      },
      takeRecoveredExports: async () => {
         const recovered = await recovery;
         if (recoveryTaken) return [];
         recoveryTaken = true;
         return recovered;
      },
   });
   ipcMain.on(IpcEvents.windowAction, (event, value: unknown) => {
      if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) return;
      if (value === "minimize") window.minimize();
      if (value === "maximize") {
         if (window.isMaximized()) window.unmaximize();
         else window.maximize();
      }
      if (value === "close") window.close();
      if (value === "enterFullscreen") {
         if (!window.isFullScreen()) window.setFullScreen(true);
         // Focus after the Windows fullscreen resize, so the shell lowers the taskbar for this window.
         if (process.platform === "win32" && process.env["ATTACUT_HIDDEN"] !== "1") {
            window.moveTop();
            window.focus();
         }
      }
      if (value === "exitFullscreen" && window.isFullScreen()) window.setFullScreen(false);
   });
   // External launchers can pass their own dev server URL through the environment.
   if (!isPackagedApp() && process.env["ELECTRON_RENDERER_URL"]) await window.loadURL(process.env["ELECTRON_RENDERER_URL"]);
   else await window.loadURL("app://editor/index.html");
}
if (!ownsInstance) app.quit();
else
   void start().catch((error: unknown) => {
      sourceProbe.cancelPrefetch();
      console.error(error);
      appLog.crashed(`startup: ${errorText(error)}`);
      // A native dialog from a hidden test process would linger on screen, so tests fail through the log.
      if (process.env["ATTACUT_TESTING"] === "1") {
         app.exit(1);
         return;
      }
      dialog.showErrorBox("Could not start AttaCut", error instanceof Error ? error.message : String(error));
      app.exit(1);
   });
