import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");

/**
 * The media engine development runs use: ATTACUT_MEDIA_PATH when set (CI sets it to the release
 * build), else native/build, rebuilt against the system FFmpeg when any engine source is newer.
 */
export function ensureEngine(): string {
   const configured = process.env["ATTACUT_MEDIA_PATH"];
   if (configured) return configured;
   const binary = join(root, "native", "build", `attacut-media${process.platform === "win32" ? ".exe" : ""}`);
   const sources = join(root, "native", "src");
   const built = existsSync(binary) ? statSync(binary).mtimeMs : 0;
   const stale =
      readdirSync(sources).some((name) => statSync(join(sources, name)).mtimeMs > built) || statSync(join(root, "native", "build.sh")).mtimeMs > built;
   if (!stale) return binary;
   if (process.platform === "win32" && !process.env["MSYSTEM"])
      throw new Error(
         "Build the media engine in an MSYS2 MinGW shell with native/build.sh, or download a media-win-x64 artifact from CI and set ATTACUT_MEDIA_PATH to its attacut-media.exe."
      );
   execFileSync("bash", [join(root, "native", "build.sh")], { stdio: ["ignore", "ignore", "inherit"] });
   return binary;
}

if (import.meta.main) console.log(ensureEngine());
