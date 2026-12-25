// Shared with AcroClip and Deduup. Only the imports and the app block differ, so copy every change to all three.
import { app, net } from "electron";
import { createHash } from "node:crypto";
import { constants, copyFileSync, existsSync, linkSync, mkdtempSync, rmSync } from "node:fs";
import { copyFile, link, open, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import type { AppUpdater } from "electron-updater";
import type { AvailableUpdate, UpdateStatus } from "../shared/types.ts";
import { isPackagedApp } from "./identity.ts";
import { showUpdateSplash } from "./splash.ts";

const product = "AttaCut";
const repository = "NoomStuff/AttaCut";
const testFlag = "ATTACUT_TESTING";
const testServerVariable = "ATTACUT_TEST_UPDATE_SERVER";

const releaseSchema = z.object({
   tag_name: z.string(),
   name: z.string().nullable(),
   html_url: z.url(),
   draft: z.boolean(),
   prerelease: z.boolean(),
});

export function isNewerVersion(candidate: string, current: string): boolean {
   const parse = (value: string) => /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value.trim());
   const next = parse(candidate);
   const installed = parse(current);
   if (!next || !installed) return false;
   for (let index = 1; index <= 3; index++) {
      if (Number(next[index]) !== Number(installed[index])) return Number(next[index]) > Number(installed[index]);
   }
   if (!next[4] || !installed[4]) return !next[4] && !!installed[4];
   const a = next[4].split(".");
   const b = installed[4].split(".");
   for (let index = 0; index < Math.max(a.length, b.length); index++) {
      const left = a[index];
      const right = b[index];
      if (left === right) continue;
      if (left === undefined || right === undefined) return right === undefined;
      const leftNumeric = /^\d+$/.test(left);
      const rightNumeric = /^\d+$/.test(right);
      if (leftNumeric && rightNumeric) return Number(left) > Number(right);
      if (leftNumeric !== rightNumeric) return !leftNumeric;
      return left > right;
   }
   return false;
}

/** Only test launches may point updates at a loopback server, so release traffic cannot be redirected. */
export function testUpdateServer(environment: NodeJS.ProcessEnv = process.env): string | null {
   const server = environment[testServerVariable];
   if (environment[testFlag] !== "1" || !server) return null;
   try {
      const url = new URL(server);
      return url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname) ? url.href.replace(/\/$/, "") : null;
   } catch {
      return null;
   }
}

export function updateEndpoints(environment: NodeJS.ProcessEnv = process.env): { releases: string; feed: string } {
   const server = testUpdateServer(environment);
   if (server) return { releases: `${server}/releases/latest`, feed: `${server}/feed/` };
   // The feed is latest.yml from the newest release, via GitHub's latest-release redirect.
   return { releases: `https://api.github.com/repos/${repository}/releases/latest`, feed: `https://github.com/${repository}/releases/latest/download/` };
}

export async function fetchAvailableUpdate(
   currentVersion: string,
   request: (url: string, init: RequestInit) => Promise<Response>,
   url = updateEndpoints().releases
): Promise<AvailableUpdate | null> {
   const response = await request(url, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": `${product}/${currentVersion}` },
      signal: AbortSignal.timeout(30_000),
   });
   if (!response.ok) throw new Error(`Update check failed with ${response.status}.`);
   const release = releaseSchema.parse(await response.json());
   // The release page opens in the browser, so only this repository's release URLs are accepted.
   if (!testUpdateServer() && !release.html_url.startsWith(`https://github.com/${repository}/releases/`))
      throw new Error("The update check returned an unexpected release URL.");
   const version = release.tag_name.replace(/^v/, "");
   if (release.draft || release.prerelease || !isNewerVersion(version, currentVersion)) return null;
   const name = release.name?.trim() ?? "";
   return { version, name: name.length > 0 ? name : `${product} ${version}`, url: release.html_url, mode: "releases" };
}

export function updateMode(): AvailableUpdate["mode"] {
   if (!isPackagedApp()) return "releases";
   if (process.platform === "win32")
      return process.env["PORTABLE_EXECUTABLE_FILE"] ? "download" : existsSync(join(process.resourcesPath, "app-update.yml")) ? "automatic" : "releases";
   if (process.platform === "linux") return process.env["APPIMAGE"] && existsSync(join(process.resourcesPath, "app-update.yml")) ? "automatic" : "releases";
   // Squirrel.Mac only updates signed apps, and Mac builds are unsigned, so Mac users get the release page.
   return "releases";
}

interface Spawner {
   spawnLog?: (command: string, args?: string[], ...rest: unknown[]) => Promise<boolean>;
}

/**
 * Skips the NSIS CRC check on update runs. electron-updater already verified the installer's
 * SHA-512, and NSIS would otherwise show a "verifying installer" window even under /S.
 * Installers started by hand keep the check.
 */
export function skipInstallerCrc(updater: unknown): void {
   const target = updater as Spawner;
   const spawn = target.spawnLog;
   if (typeof spawn !== "function") return;
   target.spawnLog = (command, args = [], ...rest) =>
      spawn.call(
         updater,
         command,
         args.flatMap((arg) => (arg === "--updated" ? [arg, "/NCRC"] : [arg])),
         ...rest
      );
}

/**
 * electron-updater deletes the running AppImage before it moves the new one over, so a full drive would leave no app at all.
 * This puts the new one in a folder beside it first, which turns that move into a rename. Returns the cleanup for afterwards.
 */
export function stageAppImage(updater: unknown, download: string, appImage: string): (installed: boolean) => void {
   const folder = mkdtempSync(join(dirname(appImage), `.${product}-update-`));
   const removeFolder = () => rmSync(folder, { recursive: true, force: true });
   const staged = join(folder, basename(download));
   try {
      try {
         linkSync(download, staged);
      } catch {
         copyFileSync(download, staged);
      }
   } catch (error) {
      removeFolder();
      throw error;
   }
   Object.defineProperty(updater, "installerPath", { value: staged, configurable: true });
   return (installed) => {
      Reflect.deleteProperty(updater as object, "installerPath");
      removeFolder();
      if (installed) rmSync(download, { force: true });
   };
}

export class UpdateManager {
   private readonly changed: (status: UpdateStatus) => void;
   private readonly log: (message: string) => void;
   private installFailed: ((message: string) => void) | null = null;
   private updater: AppUpdater | null = null;
   private current: AvailableUpdate | null = null;
   private busy = false;
   private readyVersion: string | null = null;
   private automaticVersion: string | null = null;
   private automaticRunning = false;
   private automaticWired = false;
   downloadedPath: string | null = null;
   constructor(changed: (status: UpdateStatus) => void, log: (message: string) => void = () => undefined) {
      this.changed = changed;
      this.log = log;
   }

   emit(status: UpdateStatus): void {
      this.changed(status);
   }

   get readyUpdate(): AvailableUpdate | null {
      return this.isReady ? this.current : null;
   }

   get isReady(): boolean {
      return this.readyVersion !== null && this.readyVersion === this.current?.version && this.updater !== null;
   }

   private get awaitingInstall(): boolean {
      return this.installFailed !== null;
   }

   offer(update: AvailableUpdate): AvailableUpdate {
      const mode = updateMode();
      this.current = { ...update, mode };
      if (mode === "automatic" && !this.automaticRunning && !this.isReady) void this.prepareAutomatic(this.current);
      return this.current;
   }

   private async prepareAutomatic(update: AvailableUpdate): Promise<void> {
      this.automaticRunning = true;
      this.automaticVersion = update.version;
      try {
         // Some loaders expose the CommonJS module under default.
         const module = (await import("electron-updater")) as { autoUpdater?: AppUpdater; default?: { autoUpdater?: AppUpdater } };
         const updater = module.autoUpdater ?? module.default?.autoUpdater;
         if (updater === undefined) throw new Error("electron-updater is unavailable.");
         this.updater = updater;
         // GitHub's download host does not answer multi-range requests, so differential downloads fetch one range at a time.
         updater.setFeedURL({ provider: "generic", url: updateEndpoints().feed, useMultipleRangeRequest: false });
         // Logging matters: electron-updater falls back to elevation or an interactive installer without saying why.
         updater.logger = {
            info: (message?: unknown) => this.log(`updater: ${String(message)}`),
            warn: (message?: unknown) => this.log(`updater warning: ${String(message)}`),
            error: (message?: unknown) => this.log(`updater error: ${String(message)}`),
         };
         updater.autoDownload = true;
         updater.autoInstallOnAppQuit = false;
         // electron-updater is a module singleton, so wiring listeners once stops repeated offers from stacking handlers.
         if (!this.automaticWired) {
            this.automaticWired = true;
            if (process.platform === "win32") skipInstallerCrc(updater);
            updater.on("update-available", (info) => {
               this.automaticVersion = info.version;
            });
            updater.on("download-progress", (progress) =>
               this.emit({ phase: "downloading", version: this.automaticVersion ?? update.version, percent: Math.round(progress.percent) })
            );
            updater.on("update-downloaded", (info) => {
               this.readyVersion = info.version;
               this.emit({ phase: "ready", version: info.version, percent: 100 });
            });
            updater.on("error", (error: unknown) => {
               this.log(`updater error: ${error instanceof Error ? error.message : String(error)}`);
               const failed = this.installFailed;
               this.installFailed = null;
               if (failed) {
                  failed("Couldn't install the update. Download it from the release page.");
                  return;
               }
               this.emit({
                  phase: "error",
                  version: this.automaticVersion ?? update.version,
                  percent: null,
                  message: this.isReady
                     ? "Couldn't install the update. Download it from the release page."
                     : "Couldn't download the update. Get it from the release page.",
               });
            });
         }
         this.emit({ phase: "downloading", version: update.version, percent: null });
         const result = await updater.checkForUpdates();
         if (result?.downloadPromise) await result.downloadPromise;
         if (this.readyVersion !== update.version)
            this.emit({
               phase: "error",
               version: update.version,
               percent: null,
               message: "The update isn't available for this system yet. Get it from the release page.",
            });
      } catch (error) {
         this.log(`updater error: ${error instanceof Error ? error.message : String(error)}`);
         this.emit({ phase: "error", version: update.version, percent: null, message: "Couldn't download the update. Get it from the release page." });
      } finally {
         this.automaticRunning = false;
         // A newer release can be offered while the previous package is downloading.
         if (this.current?.mode === "automatic" && this.current.version !== update.version && !this.isReady) void this.prepareAutomatic(this.current);
      }
   }

   /**
    * Starts the silent installer and quits. Callers finish their own teardown first.
    * `failed` runs when the installer could not start.
    */
   install(failed: (message: string) => void = () => undefined): void {
      const updater = this.updater;
      const version = this.readyVersion;
      if (!this.isReady || updater === null || version === null) throw new Error("The update isn't ready yet.");
      // Without the package, electron-updater opens the Windows installer interactively
      // (its ENOENT fallback), and on Linux it deletes the app with nothing to replace it.
      const installer = (updater as unknown as { installerPath?: string | null }).installerPath;
      if (installer !== undefined && (!installer || !existsSync(installer))) {
         this.readyVersion = null;
         throw new Error("The downloaded update is missing. Check for updates to download it again.");
      }
      const appImage = process.platform === "linux" ? process.env["APPIMAGE"] : undefined;
      let finish: ReturnType<typeof stageAppImage> | undefined;
      try {
         if (installer && appImage) finish = stageAppImage(updater, installer, appImage);
      } catch (error) {
         this.log(`updater error: ${error instanceof Error ? error.message : String(error)}`);
         throw new Error("Couldn't install the update. Download it from the release page.", { cause: error });
      }
      this.installFailed = failed;
      this.log(`updater: restarting from ${app.getVersion()} to install ${version}`);
      // The splash covers the silent installer run, when no app window is on screen.
      showUpdateSplash(installer ?? null);
      // Installs silently and relaunches. The NSIS installer gets --updated /S --force-run.
      updater.quitAndInstall(true, true);
      // electron-updater replaces the AppImage before it returns, and has reported a failure by then.
      finish?.(this.awaitingInstall);
   }

   async downloadPortable(version: string): Promise<void> {
      if (this.busy || this.current?.mode !== "download" || this.current.version !== version || !/^\d+\.\d+\.\d+$/.test(version))
         throw new Error("This download isn't available.");
      this.busy = true;
      let temporary: string | null = null;
      let temporaryOwned = false;
      // The watchdog aborts after 30 seconds without progress, so a stalled connection cannot hold the download slot.
      const abort = new AbortController();
      const guarded = <T>(work: Promise<T>): Promise<T> =>
         new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => {
               abort.abort();
               reject(new Error("The download stalled and was canceled."));
            }, 30000);
            work.then(
               (value) => {
                  clearTimeout(timer);
                  resolve(value);
               },
               (error: unknown) => {
                  clearTimeout(timer);
                  reject(error instanceof Error ? error : new Error("The download failed."));
               }
            );
         });
      try {
         const name = `${product}-windows-${process.arch}-portable.exe`;
         const releaseResponse = await guarded(
            net.fetch(`https://api.github.com/repos/${repository}/releases/tags/v${version}`, {
               headers: { Accept: "application/vnd.github+json", "User-Agent": `${product}/${app.getVersion()}` },
               signal: abort.signal,
            })
         );
         if (!releaseResponse.ok) throw new Error("Couldn't find that release.");
         const release = z
            .object({ assets: z.array(z.object({ name: z.string(), browser_download_url: z.url(), digest: z.string().nullable().optional() })) })
            .parse(await guarded(releaseResponse.json()));
         const asset = release.assets.find((entry) => entry.name === name);
         if (!asset) throw new Error("The matching download is missing from this release.");
         const expectedHash = asset.digest?.startsWith("sha256:") ? asset.digest.slice(7) : null;
         if (!expectedHash || !/^[0-9a-f]{64}$/i.test(expectedHash)) throw new Error("Couldn't verify the download.");
         const directory = app.getPath("downloads");
         // The saved copy keeps the version, so several portable downloads stay apart.
         const stem = `${product}-${version}-windows-${process.arch}-portable`;
         let destination = join(directory, `${stem}.exe`);
         for (let index = 2; existsSync(destination) || existsSync(`${destination}.part`); index++) destination = join(directory, `${stem} (${index}).exe`);
         temporary = `${destination}.part`;
         const response = await guarded(net.fetch(asset.browser_download_url, { signal: abort.signal }));
         if (!response.ok || !response.body) throw new Error("The download failed.");
         const file = await open(temporary, "wx");
         temporaryOwned = true;
         const reader = response.body.getReader();
         const hash = createHash("sha256");
         const total = Number(response.headers.get("content-length")) || 0;
         let received = 0;
         let lastReported: number | null | undefined;
         try {
            for (;;) {
               const { done, value } = await guarded(reader.read());
               if (done) break;
               hash.update(value);
               await file.writeFile(value);
               received += value.length;
               const percent = total ? Math.min(99, Math.round((received / total) * 100)) : null;
               if (percent !== lastReported) {
                  lastReported = percent;
                  this.emit({ phase: "downloading", version, percent });
               }
            }
         } finally {
            await file.close();
         }
         if (hash.digest("hex").toLowerCase() !== expectedHash.toLowerCase()) throw new Error("The download was damaged. Download it again.");
         // Publish without overwriting a file created mid-download. Some filesystems lack hard links, so fall back to an exclusive copy.
         // Windows reports a hard link on exFAT as EISDIR.
         try {
            await link(temporary, destination);
         } catch (error) {
            if (!["ENOTSUP", "ENOSYS", "EPERM", "EISDIR", "EXDEV", "EOPNOTSUPP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
            await copyFile(temporary, destination, constants.COPYFILE_EXCL);
         }
         await rm(temporary);
         temporaryOwned = false;
         temporary = null;
         this.downloadedPath = destination;
         this.emit({ phase: "downloaded", version, percent: 100, message: `Saved ${basename(destination)} to Downloads.`, path: destination });
      } catch (error) {
         this.emit({ phase: "error", version, percent: null, message: error instanceof Error ? error.message : "The download failed." });
         throw error;
      } finally {
         abort.abort();
         if (temporary && temporaryOwned) await rm(temporary, { force: true }).catch(() => undefined);
         this.busy = false;
      }
   }
}
