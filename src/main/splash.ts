// Shared with AcroClip and Deduup. On Windows the product executable is the launcher from scripts/splash,
// which shows the splash and starts this Electron runtime, renamed <Product>-app.exe.
import type { BrowserWindow } from "electron";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

const product = "AttaCut";
const signalVariable = "ATTACUT_SPLASH_SIGNAL";
const accent = "#9bc9f0";

/**
 * Fades the window content to its background with a spinner while work finishes after a close.
 * The returned function restores the content if the close is called off.
 */
export async function fadeForExit(window: BrowserWindow): Promise<() => void> {
   if (window.isDestroyed() || !window.isVisible()) return () => undefined;
   const css = `
      html { background: ${window.getBackgroundColor()} !important; }
      body > * { opacity: 0 !important; transition: opacity 160ms ease-out !important; pointer-events: none !important; }
      html::after {
         content: ""; position: fixed; z-index: 2147483647; top: 50%; left: 50%; width: 22px; height: 22px; margin: -14px 0 0 -14px;
         border: 3px solid rgba(255, 255, 255, 0.11); border-top-color: ${accent}; border-radius: 50%; animation: app-exiting-spin 0.8s linear infinite;
      }
      @keyframes app-exiting-spin { to { transform: rotate(360deg); } }`;
   const key = await window.webContents.insertCSS(css).catch(() => null);
   return () => {
      if (key && !window.isDestroyed()) void window.webContents.removeInsertedCSS(key).catch(() => undefined);
   };
}

/** Relaunches and login starts use the launcher beside this runtime, so they show the splash too. */
export function launcherPath(): string {
   const launcher = join(dirname(process.execPath), `${product}.exe`);
   return process.platform === "win32" && basename(process.execPath) === `${product}-app.exe` && existsSync(launcher) ? launcher : process.execPath;
}

/** Writes the signal file that closes the launcher's splash. */
export function releaseSplash(): void {
   const signal = process.env[signalVariable];
   if (!signal) return;
   Reflect.deleteProperty(process.env, signalVariable);
   void writeFile(signal, "1").catch(() => undefined);
}

/**
 * Shows a progress splash while a Windows update installs, so the app never seems to vanish.
 * It runs from a temporary copy, because the installer replaces every file in the app folder.
 * It closes when the updated app's launcher or window shows. The copy keeps its own name, so an
 * installer that stops the app by executable name leaves it alone.
 */
export function showUpdateSplash(installer: string | null): void {
   if (process.platform !== "win32") return;
   const splash = join(process.resourcesPath, "splash.exe");
   const icon = join(process.resourcesPath, "icons", "icon.png");
   if (!existsSync(splash)) return;
   try {
      const folder = join(tmpdir(), `${product.toLowerCase()}-update-splash`);
      const copy = join(folder, `${product}-update.exe`);
      mkdirSync(folder, { recursive: true });
      copyFileSync(splash, copy);
      if (existsSync(icon)) copyFileSync(icon, join(folder, "icon.png"));
      const watched = [String(process.pid), process.execPath, ...(installer ? [installer] : [])];
      spawn(copy, ["--update", join(folder, "icon.png"), ...watched], { detached: true, stdio: "ignore", windowsHide: false }).unref();
   } catch {
      // Without the splash the update still installs.
   }
}
