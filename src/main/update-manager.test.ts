import { createHash } from "node:crypto";
import { renameSync, unlinkSync } from "node:fs";
import { chmod, link, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { app, net } from "electron";
import type * as NodeFs from "node:fs";
import type * as FileOperations from "node:fs/promises";
import { UpdateManager } from "./update-manager";

vi.mock("electron", () => ({ app: { getVersion: () => "0.14.1", getPath: vi.fn() }, net: { fetch: vi.fn() } }));
vi.mock("./identity", () => ({ isPackagedApp: () => true }));
vi.mock("node:fs", async (original) => {
   const actual = await original<typeof NodeFs>();
   return { ...actual, existsSync: (path: string) => path.endsWith("app-update.yml") || actual.existsSync(path) };
});
vi.mock("node:fs/promises", async (original) => {
   const actual = await original<typeof FileOperations>();
   return { ...actual, link: vi.fn(actual.link) };
});
const automatic = await vi.hoisted(async () => {
   const { EventEmitter } = await import("node:events");
   return Object.assign(new EventEmitter(), { setFeedURL: vi.fn(), checkForUpdates: vi.fn(), quitAndInstall: vi.fn() });
});
vi.mock("electron-updater", () => ({ autoUpdater: automatic }));
const folders: string[] = [];
afterEach(async () => {
   vi.unstubAllEnvs();
   vi.resetAllMocks();
   automatic.removeAllListeners();
   Reflect.deleteProperty(automatic, "installerPath");
   for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});
const release = { version: "0.15.0", name: "next", url: "https://github.com/NoomStuff/AttaCut/releases/tag/v0.15.0", mode: "releases" as const };
function manager() {
   const send = vi.fn();
   return { manager: new UpdateManager((status) => send("update:status", status)), send };
}
it.skipIf(process.platform !== "win32").each(["checksum", "success", "success on exFAT"])("portable download: %s", async (scenario) => {
   vi.stubEnv("PORTABLE_EXECUTABLE_FILE", "portable.exe");
   const folder = await mkdtemp(join(tmpdir(), "attacut-update-"));
   folders.push(folder);
   vi.mocked(app.getPath).mockReturnValue(folder);
   const bytes = Buffer.from("verified executable");
   const name = `AttaCut-windows-${process.arch}-portable.exe`;
   const local = `AttaCut-0.15.0-windows-${process.arch}-portable.exe`;
   await writeFile(join(folder, local), "existing download");
   vi.mocked(net.fetch).mockResolvedValueOnce(
      Response.json({
         assets: [{ name, browser_download_url: "https://example.com/app", digest: "sha256:" + createHash("sha256").update(bytes).digest("hex") }],
      })
   );
   vi.mocked(net.fetch).mockResolvedValueOnce(new Response(scenario === "checksum" ? Buffer.from("corrupt") : bytes));
   const { manager: updates, send } = manager();
   await updates.offer(release);
   if (scenario === "success on exFAT") vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error("EISDIR: link"), { code: "EISDIR" }));
   if (scenario.startsWith("success")) {
      await updates.downloadPortable(release.version);
      expect(await readFile(updates.downloadedPath!)).toEqual(bytes);
      expect(send).toHaveBeenLastCalledWith("update:status", expect.objectContaining({ phase: "downloaded", percent: 100 }));
   } else {
      await expect(updates.downloadPortable(release.version)).rejects.toThrow();
      expect(updates.downloadedPath).toBeNull();
      expect(send).toHaveBeenLastCalledWith("update:status", expect.objectContaining({ phase: "error" }));
   }
   expect(await readFile(join(folder, local), "utf8")).toBe("existing download");
   expect((await readdir(folder)).some((file) => file.endsWith(".part"))).toBe(false);
});

it.skipIf(process.platform !== "linux").each(["installs", "download gone", "folder read-only", "install fails"])(
   "never leaves an AppImage without an app: %s",
   async (scenario) => {
      const apps = await mkdtemp(join(tmpdir(), "attacut-appimage-"));
      const downloads = await mkdtemp(join(tmpdir(), "attacut-appimage-download-"));
      folders.push(apps, downloads);
      const appImage = join(apps, "AttaCut.AppImage");
      const download = join(downloads, "AttaCut-linux-x64.AppImage");
      await writeFile(appImage, "old");
      if (scenario !== "download gone") await writeFile(download, "new");
      if (scenario === "folder read-only") await chmod(apps, 0o555);
      vi.stubEnv("PORTABLE_EXECUTABLE_FILE", "");
      vi.stubEnv("APPIMAGE", appImage);
      Object.defineProperty(process, "resourcesPath", { value: tmpdir(), configurable: true });
      const updater = Object.assign(automatic, { installerPath: download });
      // What electron-updater does: delete the old app first, then move the new one over it.
      updater.quitAndInstall.mockImplementation(() => {
         if (scenario === "install fails") return void updater.emit("error", new Error("busy"));
         expect(dirname(dirname(updater.installerPath))).toBe(apps);
         unlinkSync(appImage);
         renameSync(updater.installerPath, appImage);
      });
      updater.checkForUpdates.mockResolvedValueOnce(null);
      const { manager: updates } = manager();
      updates.offer(release);
      await vi.waitFor(() => expect(updater.checkForUpdates).toHaveBeenCalled());
      updater.emit("update-downloaded", { version: release.version });
      const failed = vi.fn();
      const install = () => updates.install(failed);
      if (scenario === "download gone") expect(install).toThrow("Check for updates to download it again.");
      else if (scenario === "folder read-only") expect(install).toThrow("Download it from the release page.");
      else install();
      expect(failed).toHaveBeenCalledTimes(scenario === "install fails" ? 1 : 0);
      expect(await readFile(appImage, "utf8")).toBe(scenario === "installs" ? "new" : "old");
      expect(await readdir(apps)).toEqual(["AttaCut.AppImage"]);
      await chmod(apps, 0o755);
      expect(await readdir(downloads)).toEqual(["folder read-only", "install fails"].includes(scenario) ? ["AttaCut-linux-x64.AppImage"] : []);
   }
);
