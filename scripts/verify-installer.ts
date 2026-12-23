import { requireDisposableDesktop } from "./test-isolation";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readdir, readFile, writeFile, rm, cp } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve, join, dirname } from "node:path";
import { tmpdir } from "node:os";
import manifest from "../package.json";
import { _electron as electron } from "@playwright/test";

// Presses Next on every setup page until the installer closes itself.
const pressNext = `
$ErrorActionPreference = "Stop"
Add-Type -Namespace Win -Name Api -MemberDefinition @"
[DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr window, int id);
[DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr window);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
[DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, uint message, IntPtr wide, IntPtr low);
"@
$setup = Start-Process -FilePath $env:SETUP_FILE -ArgumentList "/currentuser", "/D=$env:SETUP_FOLDER" -PassThru
$null = $setup.Handle
$deadline = (Get-Date).AddSeconds(150)
while (-not $setup.HasExited) {
   if ((Get-Date) -gt $deadline) { $setup.Kill(); throw "Setup did not finish." }
   Start-Sleep -Milliseconds 500
   $setup.Refresh()
   $window = $setup.MainWindowHandle
   if (-not $window -or $window -eq [IntPtr]::Zero) { continue }
   $next = [Win.Api]::GetDlgItem($window, 1)
   if ([Win.Api]::IsWindowVisible($next) -and [Win.Api]::IsWindowEnabled($next)) {
      $null = [Win.Api]::PostMessage($window, 0x111, [IntPtr]1, $next)
   }
}
exit $setup.ExitCode`;

/** Uninstalling deletes the install folder, so choosing a drive must never install into its root. */
async function verifyDriveRoot(installer: string, folder: string, guid: string): Promise<void> {
   const drive = [..."TUVWXYZ"].map((letter) => `${letter}:`).find((letter) => !existsSync(`${letter}\\`));
   if (!drive) throw new Error("The installer test found no free drive letter.");
   await mkdir(folder);
   await writeFile(join(folder, "keep.txt"), "user file");
   execFileSync("subst", [drive, folder], { windowsHide: true });
   const app = join(folder, "AttaCut");
   const uninstaller = join(app, "Uninstall AttaCut.exe");
   try {
      const silent = spawnSync(installer, ["/S", "/currentuser", `/D=${drive}\\`], { windowsHide: true, timeout: 180_000 });
      const written = await readdir(folder);
      if (silent.status !== 2 || written.length !== 1)
         throw new Error(`A silent install to a drive root exited with ${silent.status} and left ${written.join(", ")}.`);
      execFileSync("powershell", ["-NoProfile", "-Command", pressNext], {
         stdio: "inherit",
         timeout: 180_000,
         env: { ...process.env, SETUP_FILE: installer, SETUP_FOLDER: `${drive}\\` },
      });
      const location = execFileSync("reg", ["query", `HKCU\\Software\\${guid}`, "/v", "InstallLocation"]).toString();
      if (!location.includes(`${drive}\\AttaCut`) || !existsSync(join(app, "AttaCut.exe")))
         throw new Error(`Choosing a drive root installed to the wrong folder: ${location.trim()}`);
      execFileSync(uninstaller, ["/S", "/currentuser", `_?=${drive}\\AttaCut`], { windowsHide: true, timeout: 180_000 });
      if (!existsSync(join(folder, "keep.txt"))) throw new Error("Uninstalling deleted a file outside the app folder.");
      console.log(`Drive root checks passed on ${drive}`);
   } finally {
      execFileSync("subst", [drive, "/D"], { windowsHide: true });
   }
}

// A separate NSIS identity, shortcut name, shell verb and installation folder
// prevent tests from discovering or modifying the user's real installation.
export async function verifyInstaller(): Promise<void> {
   if (process.platform !== "win32") return;
   requireDisposableDesktop();
   await mkdir("work", { recursive: true });
   const root = await mkdtemp(resolve("work/installer-test-"));
   const guid = randomUUID();
   const identity = `dev.attacut.installtest.${guid}`;
   const packageName = `attacut-installtest-${guid}`;
   const localAppData = process.env["LOCALAPPDATA"];
   if (!localAppData) throw new Error("Windows test requires LOCALAPPDATA.");
   const updaterCache = join(localAppData, `${packageName}-updater`);
   const installRoot = await mkdtemp(join(tmpdir(), "trim-install-"));
   if (dirname(installRoot) !== resolve(tmpdir())) throw new Error("Installer test escaped the temporary directory.");
   const install = join(installRoot, "video");
   const profile = join(root, "profile");
   const testOutput = join(root, "ui-results");
   const include = join(root, "installer.nsh");
   // Omit only the final completion page so an interactive upgrade must pass
   // every preceding page without input and exit. A repeated setup choice
   // instead waits for input and fails the process timeout.
   await writeFile(include, `!include "${resolve("build/installer.nsh")}"\nAutoCloseWindow true\n!macro customFinishPage\n!macroend\n`);
   await mkdir(profile);
   await writeFile(join(profile, "installer-preserve.txt"), "preserve user file");
   const command = (file: string, args: string[]) => execFileSync(file, args, { stdio: "pipe", windowsHide: true, timeout: 180_000 });
   try {
      for (const [stage, version] of [
         ["baseline", "0.0.1"],
         ["upgrade", manifest.version],
         ["silent-upgrade", manifest.version],
      ] as const) {
         const settings = join(profile, "settings.json");
         const previousSettings = existsSync(settings) ? await readFile(settings, "utf8") : null;
         const config = join(root, `${stage}.json`);
         await writeFile(
            config,
            JSON.stringify({
               ...manifest.build,
               appId: identity,
               compression: "store",
               extraMetadata: { version, name: packageName },
               fileAssociations: [],
               directories: { output: join(root, stage) },
               nsis: { ...manifest.build.nsis, include, guid, differentialPackage: false, shortcutName: `AttaCut Test ${guid}`, runAfterFinish: false },
            })
         );
         execFileSync(
            process.execPath,
            [
               "x",
               "--no-install",
               "electron-builder",
               "--win",
               "nsis",
               "--x64",
               "--prepackaged",
               resolve("release/win-unpacked"),
               "--config",
               config,
               "--publish=never",
            ],
            { stdio: "inherit", windowsHide: true }
         );
         const installer = join(root, stage, `AttaCut-${version}-win-x64-Installer.exe`);
         if (stage === "baseline") await verifyDriveRoot(installer, join(installRoot, "drive"), guid);
         command(
            installer,
            stage === "baseline" ? ["/S", "/currentuser", `/D=${install}`] : stage === "silent-upgrade" ? ["/S", "--updated", "/currentuser"] : []
         );
         if (previousSettings !== null && (await readFile(settings, "utf8")) !== previousSettings) throw new Error("Installer changed profile settings.");
         const location = command("reg", ["query", `HKCU\\Software\\${guid}`, "/v", "InstallLocation"]).toString();
         if (!location.includes(install) || !existsSync(join(install, "AttaCut.exe"))) throw new Error(`${stage} did not preserve its installation location.`);
         const environment: Record<string, string> = {
            ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
            ATTACUT_TESTING: "1",
            ATTACUT_HIDDEN: "1",
            ATTACUT_USER_DATA: profile,
            ATTACUT_OPEN_FILE: "",
         };
         delete environment["ELECTRON_RUN_AS_NODE"];
         const app = await electron.launch({ executablePath: join(install, "AttaCut-app.exe"), env: environment });
         try {
            const page = await app.firstWindow();
            await page.locator(".app-shell").waitFor({ state: "attached" });
            if ((await app.evaluate(({ app }) => app.getPath("userData"))) !== profile) throw new Error("Installed test app did not use its isolated profile.");
         } finally {
            await app.close();
         }
         if ((await readFile(join(profile, "installer-preserve.txt"), "utf8")) !== "preserve user file") throw new Error("Installer changed a user file.");
         console.log(`Isolated per-user ${stage} passed at ${install}`);
      }
      const installedEnvironment = {
         ...process.env,
         ATTACUT_TEST_OUTPUT: testOutput,
         ATTACUT_EXECUTABLE: join(install, "AttaCut-app.exe"),
         ATTACUT_MEDIA_PATH: join(install, "resources/media/attacut-media.exe"),
      };
      // Packages ship only the engine, so fixtures come from the job's ffmpeg test tools.
      execFileSync(process.execPath, ["tests/create-fixtures.ts"], { stdio: "inherit", windowsHide: true, env: installedEnvironment });
      execFileSync(
         process.execPath,
         ["x", "--no-install", "playwright", "test", "--project=ui", "tests/ui/editor-session.spec.mjs", "tests/ui/export-workflow.spec.mjs"],
         {
            stdio: "inherit",
            windowsHide: true,
            env: installedEnvironment,
         }
      );
   } catch (error) {
      if (existsSync(testOutput)) {
         const diagnostics = resolve("test-results", `installer-${guid}`);
         await mkdir(diagnostics, { recursive: true });
         await cp(testOutput, diagnostics, { recursive: true });
      }
      throw error;
   } finally {
      const uninstaller = join(install, "Uninstall AttaCut.exe");
      if (existsSync(uninstaller)) command(uninstaller, ["/S", "/currentuser", `_?=${install}`]);
      await rm(installRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
      await rm(updaterCache, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
   }
}

if (import.meta.main) await verifyInstaller();
