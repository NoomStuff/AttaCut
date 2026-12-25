import { app } from "electron";
import { join, resolve } from "node:path";
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const currentDirectory = fileURLToPath(new URL(".", import.meta.url));
// Electron reports the branded dev executable as packaged, so default_app marks dev runs.
export function isPackagedApp(): boolean {
   return app.isPackaged && !process.defaultApp;
}

export function windowIcon(): string | undefined {
   if (process.platform === "darwin") return undefined;
   const name = process.platform === "win32" ? "icon.ico" : "icon.png";
   const icon = isPackagedApp() ? join(process.resourcesPath, "icons", name) : resolve(currentDirectory, "../../build", name);
   return existsSync(icon) ? icon : undefined;
}
/** Windows keeps the icon and the jump list per ID, so a dev run needs its own or it replaces the installed app's. */
export function modelId(): string {
   return isPackagedApp() ? "dev.attacut.app" : "dev.attacut.app.development";
}
export function registerWindowsIdentity(): void {
   if (process.platform !== "win32") return;
   // Without this key, taskbar and notification labels fall back to the executable description,
   // which reads "Electron" in dev runs and in portable builds.
   const reg = (path: string, value: string, data: string) =>
      spawn("reg", ["add", path, "/v", value, "/t", "REG_SZ", "/d", data, "/f"], { windowsHide: true, stdio: "ignore" }).on("error", () => undefined);
   reg(`HKCU\\Software\\Classes\\AppUserModelId\\${modelId()}`, "DisplayName", "AttaCut");
   const icon = windowIcon();
   if (icon) reg(`HKCU\\Software\\Classes\\AppUserModelId\\${modelId()}`, "IconUri", icon);
   // A window with no AUMID shortcut takes the executable's cached name, so it is relabeled here.
   reg("HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\Shell\\MuiCache", `${process.execPath}.FriendlyAppName`, "AttaCut");
}
