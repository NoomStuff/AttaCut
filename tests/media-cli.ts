import { spawn } from "node:child_process";

/** Test-only access to the FFmpeg command line tools; the app itself links libav through its media engine. */
export const ffmpegBase = ["-hide_banner", "-loglevel", "error", "-nostdin", "-y"];

function binaryPath(name: "ffmpeg" | "ffprobe"): string {
   const configured = process.env[name === "ffmpeg" ? "FFMPEG_PATH" : "FFPROBE_PATH"];
   return configured || `${name}${process.platform === "win32" ? ".exe" : ""}`;
}

export function runMedia(name: "ffmpeg" | "ffprobe", args: string[]): Promise<string> {
   return new Promise((resolve, reject) => {
      const child = spawn(binaryPath(name), args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
      child.on("error", reject);
      child.on("close", (code) => {
         if (code === 0) resolve(Buffer.concat(stdout).toString());
         else reject(new Error(Buffer.concat(stderr).toString().trim() || `${name} exited with code ${code}`));
      });
   });
}
