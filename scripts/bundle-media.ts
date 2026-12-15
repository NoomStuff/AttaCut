import { execFileSync } from "node:child_process";
import { mkdir, copyFile, writeFile, readFile, chmod, rm, realpath } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { checkMediaBinary } from "./check-media-binary.ts";

const destination = resolve("resources/media");
// This directory contains generated files only. Remove stale binaries from other platforms.
if (destination !== join(process.cwd(), "resources", "media")) throw new Error("Unexpected media destination");
const binary = `attacut-media${process.platform === "win32" ? ".exe" : ""}`;
// Releases bundle the engine media.yml linked against the pinned static libav. Local builds use native/build.
const configured = process.env["ATTACUT_MEDIA_PATH"] || resolve("native/build", binary);
if (!existsSync(configured)) throw new Error(`${configured} is missing. Run native/build.sh, or set ATTACUT_MEDIA_PATH to a built engine.`);
const source = await realpath(configured);
try {
   checkMediaBinary(source);
} catch (error) {
   // A package from a development engine only runs where its FFmpeg libraries are installed.
   if (process.env["CI"]) throw error;
   console.warn(`${(error as Error).message}\nThis package only runs on machines with the same FFmpeg libraries.`);
}
// CI ships only an engine that carries every codec; a development build may link a smaller system FFmpeg.
const check = (() => {
   try {
      return { complete: true, report: execFileSync(source, ["--check"], { encoding: "utf8" }).trim() };
   } catch (error) {
      return { complete: false, report: String((error as { stderr?: unknown }).stderr ?? error).trim() };
   }
})();
if (!check.complete && process.env["CI"]) throw new Error(`The media engine is missing codecs:\n${check.report}`);
if (!check.complete) console.warn(`Bundling an incomplete development engine:\n${check.report}`);

await rm(destination, { recursive: true, force: true });
await mkdir(destination, { recursive: true });
await copyFile(source, join(destination, binary));
if (process.platform !== "win32") await chmod(join(destination, binary), 0o755);
// Run the staged executable too, so missing dependencies fail before packaging.
const version = execFileSync(join(destination, binary), ["--version"], { encoding: "utf8" }).trim();
await writeFile(
   join(destination, "provenance.json"),
   JSON.stringify(
      {
         engine: {
            path: source,
            sha256: createHash("sha256")
               .update(await readFile(source))
               .digest("hex"),
            version,
         },
      },
      null,
      2
   )
);
// Builds from scripts/build-media.sh carry their own README and LICENSE, which point to
// the corresponding sources published with each release.
const built = dirname(source);
for (const file of ["README.txt", "LICENSE.txt"]) if (existsSync(join(built, file))) await copyFile(join(built, file), join(destination, file));
if (!existsSync(join(destination, "README.txt")))
   await writeFile(
      join(destination, "README.txt"),
      "This attacut-media engine was built on the development computer against its own FFmpeg libraries. See provenance.json for its version and hash. Released builds ship an engine linked against the static libraries scripts/build-media.sh builds. FFmpeg: https://ffmpeg.org/\n"
   );
console.log(`Bundled ${version}.`);
