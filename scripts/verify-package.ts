import { hasDisposableDesktop } from "./test-isolation";
import { runDesktopTests } from "./desktop-tests";
import { spawn, execFile, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { resolve, join, sep } from "node:path";
import { canReuseMediaVerification } from "./media-verification";
import { verifyWindowsPayloads } from "./verify-windows-payloads";
import { verifyUnixPayloads } from "./verify-unix-payloads";
import { verifyInstaller } from "./verify-installer";
import { verifyUpdate } from "./verify-update";
import { version } from "../package.json";

if (!hasDisposableDesktop()) {
   await runDesktopTests("package");
   process.exit(0);
}

const [receiptFlag, receipt, ...extra] = process.argv.slice(2);
if (receiptFlag && (receiptFlag !== "--media-receipt" || !receipt || extra.length)) throw new Error("Usage: verify-package.ts [--media-receipt <path>]");

const base =
   process.platform === "win32"
      ? "release/win-unpacked"
      : process.platform === "darwin"
        ? `release/mac${process.arch === "arm64" ? "-arm64" : ""}/AttaCut.app/Contents`
        : `release/linux${process.arch === "arm64" ? "-arm64" : ""}-unpacked`;
// On Windows the product exe is the native splash launcher; the tests attach to Electron itself.
const hasLauncher = process.platform === "win32" && existsSync(resolve(base, "AttaCut-app.exe"));
const executable = resolve(
   base,
   process.platform === "win32" ? (hasLauncher ? "AttaCut-app.exe" : "AttaCut.exe") : process.platform === "darwin" ? "MacOS/AttaCut" : "attacut"
);
const resources = resolve(base, process.platform === "darwin" ? "Resources" : "resources", "media");
const extension = process.platform === "win32" ? ".exe" : "";
if (!existsSync(executable)) throw new Error(`Packaged app missing: ${executable}`);
// Version-only releases set ATTACUT_PACKAGE_SMOKE: their parent commit's candidate already
// passed the installer, update, media and UI suites on identical code. Payloads, branding,
// the launcher and bundled media still run against these exact packages.
const smoke = process.env["ATTACUT_PACKAGE_SMOKE"] === "1";
await verifyWindowsPayloads();
await verifyUnixPayloads();
if (!smoke) {
   await verifyInstaller();
   await verifyUpdate();
}
if (process.platform === "win32") {
   // Check both processes. The launcher can look correct while the runtime still says Electron.
   for (const file of new Set([executable, resolve(base, "AttaCut.exe")])) {
      const metadata = JSON.parse(
         execFileSync(
            "powershell",
            [
               "-NoProfile",
               "-Command",
               `$v = (Get-Item -LiteralPath '${file.replaceAll("'", "''")}').VersionInfo; $v | Select-Object FileDescription,ProductName,CompanyName,InternalName,OriginalFilename | ConvertTo-Json -Compress`,
            ],
            { encoding: "utf8", windowsHide: true }
         )
      ) as Record<string, string>;
      if (
         metadata["FileDescription"] !== "AttaCut" ||
         metadata["ProductName"] !== "AttaCut" ||
         Object.values(metadata).some((value) => /electron/i.test(value))
      ) {
         throw new Error(`Unbranded Windows executable: ${file}: ${JSON.stringify(metadata)}`);
      }
   }
}

// The splash launcher fronts the real exe for users, and no Playwright spec drives it
// (Electron tooling cannot attach through it), so its chain gets a direct smoke here:
// product exe starts, an app window appears, the launcher exits with the app's code.
async function smokeLauncher(): Promise<void> {
   const run = promisify(execFile);
   const launcher = resolve(base, "AttaCut.exe");
   if (!existsSync(launcher)) throw new Error(`Splash launcher missing: ${launcher}`);
   const profile = mkdtempSync(join(tmpdir(), "attacut-launcher-"));
   if (!resolve(profile).startsWith(resolve(tmpdir()) + sep)) throw new Error("Refusing to remove a profile outside the temp directory");
   const child = spawn(launcher, [], {
      cwd: base,
      env: { ...process.env, ATTACUT_TESTING: "1", ATTACUT_TEST_INACTIVE: "1", ATTACUT_HIDDEN: "0", ATTACUT_OPEN_FILE: "", ATTACUT_USER_DATA: profile },
      stdio: "ignore",
      windowsHide: true,
   });
   if (!child.pid) throw new Error("Launcher smoke failed: could not start the launcher");
   // Only inspect and close the runtime started by this launcher. An unrelated
   // AttaCut window on the user's desktop must never satisfy or be closed by this test.
   const ownedRuntime = `Get-CimInstance Win32_Process -Filter "ParentProcessId = ${child.pid} AND Name = 'AttaCut-app.exe'"`;
   let runtimePid: number | null = null;
   const exited = new Promise<number>((resolveExit, reject) => {
      child.once("exit", (exitCode) => resolveExit(exitCode ?? 1));
      child.once("error", reject);
   });
   try {
      const deadline = Date.now() + 30_000;
      let visible = false;
      while (Date.now() < deadline && !visible) {
         const { stdout } = await run(
            "powershell",
            [
               "-NoProfile",
               "-Command",
               `${ownedRuntime} | ForEach-Object { Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue } | Where-Object { $_.MainWindowTitle } | Select-Object -ExpandProperty Id`,
            ],
            { windowsHide: true }
         );
         runtimePid = Number(stdout.trim()) || null;
         visible = runtimePid !== null;
         if (!visible) await new Promise((resolve) => setTimeout(resolve, 200));
      }
      if (!visible) throw new Error("Launcher smoke failed: no app window appeared within 30s");
      const foregroundSmoke = join(profile, "foreground-smoke.exe");
      const csc = ["C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe", "C:/Windows/Microsoft.NET/Framework/v4.0.30319/csc.exe"].find(existsSync);
      if (!csc) throw new Error("Foreground smoke requires the .NET Framework compiler");
      await run(csc, ["/nologo", "/target:exe", `/out:${foregroundSmoke}`, "/r:System.Windows.Forms.dll", resolve("scripts/splash/foreground-smoke.cs")], {
         windowsHide: true,
      });
      // Separate foreground hosts keep each case independent of the previous
      // handoff. Windows need not allow a background test window to reactivate.
      for (const state of ["normal", "minimized", "normal-shell", "minimized-shell"]) {
         await run(foregroundSmoke, [String(runtimePid), launcher, resolve("work/fixture.mp4"), state], {
            env: { ...process.env, ATTACUT_TESTING: "1", ATTACUT_TEST_INACTIVE: "1", ATTACUT_HIDDEN: "0", ATTACUT_OPEN_FILE: "", ATTACUT_USER_DATA: profile },
            windowsHide: true,
            timeout: 60_000,
         });
      }
      await run(
         "powershell",
         ["-NoProfile", "-Command", `Get-Process -Id ${runtimePid} -ErrorAction SilentlyContinue | ForEach-Object { $_.CloseMainWindow() } | Out-Null`],
         { windowsHide: true }
      );
      const code = await Promise.race([exited, new Promise<number>((resolveExit) => setTimeout(() => resolveExit(-1), 15_000))]);
      if (code !== 0) throw new Error(`Launcher smoke failed: exited with ${code}`);
   } finally {
      await run(
         "powershell",
         ["-NoProfile", "-Command", `${ownedRuntime} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`],
         { windowsHide: true }
      );
      if (child.exitCode === null) child.kill();
      rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
   }
}

// Windows holds a profile for a moment after its processes are killed.
async function removeProfile(profile: string): Promise<void> {
   for (let attempt = 1; existsSync(profile); attempt++) {
      try {
         rmSync(profile, { recursive: true, force: true });
      } catch (error) {
         if (attempt === 20) throw error;
         await new Promise((resolve) => setTimeout(resolve, 500));
      }
   }
}

// A second start of the portable must hand over its video without touching the files of the running copy.
async function smokePortable(): Promise<void> {
   const portable = resolve(`release/AttaCut-${version}-win-${process.arch}.exe`);
   const profile = mkdtempSync(join(tmpdir(), "attacut-portable-"));
   if (!resolve(profile).startsWith(resolve(tmpdir()) + sep)) throw new Error("Refusing to remove a profile outside the temp directory");
   const start = (args: string[]) =>
      spawn(portable, args, {
         env: { ...process.env, ATTACUT_TESTING: "1", ATTACUT_TEST_INACTIVE: "1", ATTACUT_HIDDEN: "0", ATTACUT_OPEN_FILE: "", ATTACUT_USER_DATA: profile },
         stdio: "ignore",
         windowsHide: true,
      });
   const first = start([]);
   let second: ReturnType<typeof start> | undefined;
   try {
      const deadline = Date.now() + 60_000;
      while (!existsSync(join(profile, "lockfile"))) {
         if (Date.now() > deadline) throw new Error("Portable smoke failed: the app did not start within 60s");
         await new Promise((resolve) => setTimeout(resolve, 200));
      }
      const repeated = (second = start([resolve("work/fixture.mp4")]));
      const code = await Promise.race([
         new Promise<number | null>((resolveExit) => repeated.once("exit", resolveExit)),
         new Promise<"still running">((resolveExit) => setTimeout(() => resolveExit("still running"), 60_000)),
      ]);
      if (code !== 0) throw new Error(`Portable smoke failed: a second start did not hand over to the running copy (${code})`);
      if (first.exitCode !== null) throw new Error("Portable smoke failed: a second start ended the running copy");
   } finally {
      for (const child of [second, first])
         if (child?.pid && child.exitCode === null)
            await promisify(execFile)("taskkill", ["/F", "/T", "/PID", String(child.pid)], { windowsHide: true }).catch(() => undefined);
      await removeProfile(profile);
   }
}

// The suites drive the packaged engine. ffmpeg and ffprobe only make and inspect test media.
const tools = { FFMPEG_PATH: process.env["FFMPEG_PATH"], FFPROBE_PATH: process.env["FFPROBE_PATH"] };
if (!tools.FFMPEG_PATH || !tools.FFPROBE_PATH) throw new Error("Set FFMPEG_PATH and FFPROBE_PATH to the test media tools.");
const env = {
   ...process.env,
   FFMPEG_PATH: tools.FFMPEG_PATH,
   FFPROBE_PATH: tools.FFPROBE_PATH,
   ATTACUT_MEDIA_PATH: join(resources, `attacut-media${extension}`),
   ATTACUT_EXECUTABLE: executable,
};
if (hasLauncher) await smokeLauncher();
if (process.platform === "win32") await smokePortable();
const reusable =
   smoke || (receipt ? await canReuseMediaVerification(receipt, process.cwd(), env.ATTACUT_MEDIA_PATH, env.FFMPEG_PATH, env.FFPROBE_PATH) : false);
if (reusable) console.log("Identical source, dependencies and media tools already passed the full suite. Running bundled-media smoke and packaged UI.");
else console.log("Running the full bundled-media suite.");
execFileSync(process.execPath, reusable ? ["tests/media/packaged-smoke.ts"] : ["run", "test:media"], { stdio: "inherit", env });
const args = [
   "x",
   "--no-install",
   "playwright",
   "test",
   "--project=ui",
   "tests/ui/editor-session.spec.mjs",
   "tests/ui/export-workflow.spec.mjs",
   "tests/ui/architecture.spec.mjs",
   "tests/ui/waveform.spec.mjs",
];
if (smoke) console.log("Version-only release: skipping the packaged UI suite its parent candidate passed.");
else if (process.platform === "linux") execFileSync("xvfb-run", ["--auto-servernum", process.execPath, ...args], { stdio: "inherit", env });
else execFileSync(process.execPath, args, { stdio: "inherit", env });
