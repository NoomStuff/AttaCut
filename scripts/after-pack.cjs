// electron-builder afterPack hook, shared with AcroClip and Deduup. On Windows, the product executable
// becomes the native launcher from scripts/splash. The Electron executable moves beside it as
// <Product>-app.exe. Shortcuts and the portable stub still run the product name, so the swap stays
// invisible. Other platforms keep the stock executable.
const { execFileSync } = require("node:child_process");
const { copyFileSync, existsSync, renameSync } = require("node:fs");
const { join } = require("node:path");

function findCsc() {
   const candidates = ["C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe", "C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe"];
   return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

module.exports = async function afterPack(context) {
   if (context.electronPlatformName !== "win32") return;
   const csc = findCsc();
   // csc ships with Windows. Without it, the build would ship a different exe layout, so it fails.
   if (!csc) throw new Error("The .NET Framework compiler is missing, so the splash launcher cannot be built.");
   const product = context.packager.appInfo.productFilename;
   const appOutDir = context.appOutDir;
   const electronExe = join(appOutDir, `${product}.exe`);
   const runtimeExe = join(appOutDir, `${product}-app.exe`);
   if (!existsSync(electronExe)) throw new Error(`Packaged executable missing: ${electronExe}`);
   renameSync(electronExe, runtimeExe);
   // Builder edits the product exe after afterPack, so the renamed runtime needs its own resource pass.
   // Otherwise Task Manager and file properties show Electron's identity.
   await context.packager.signAndEditResources(runtimeExe, context.arch, appOutDir, product);
   const splash = join(context.packager.projectDir, "scripts", "splash");
   const icon = context.packager.config.win?.icon
      ? join(context.packager.projectDir, context.packager.config.win.icon)
      : join(context.packager.projectDir, "build", "icon.ico");
   execFileSync(
      csc,
      [
         "/nologo",
         "/target:winexe",
         `/out:${electronExe}`,
         `/win32icon:${icon}`,
         "/r:System.Windows.Forms.dll",
         "/r:System.Drawing.dll",
         join(splash, "splash.cs"),
         join(splash, "identity.cs"),
      ],
      { stdio: "inherit" }
   );
   // Updates run the splash from a copy, because the installer replaces the launcher while it runs.
   copyFileSync(electronExe, join(appOutDir, "resources", "splash.exe"));
};
