import { basename } from "node:path";
import { isAppFailure } from "../shared/failure";
import type { AppFailure, FailureCode } from "../shared/failure";

export interface FailureContext {
   output?: string;
   /** The file being opened, so its own problems are told apart from an export's. */
   opening?: string;
}

/** Converts raw errors here, so the renderer gets codes and not FFmpeg text. */
export function appFailure(value: unknown, context: FailureContext = {}): AppFailure {
   if (isAppFailure(value)) return value;
   const error = value as { code?: string; name?: string; message?: string; permanent?: boolean } | null;
   const detail = (error?.message ?? String(value)).slice(-12000);
   const result = (code: FailureCode, message: string, retryable = true): AppFailure => ({ kind: "attacut-error", code, message, detail, retryable });
   const path = context.output ?? context.opening;
   const file = path ? `"${basename(path)}"` : "The file";
   if (error?.name === "AbortError" || /^(?:Cancelled|Canceled|This operation was aborted)\.?$/i.test(detail)) return result("cancelled", "Cancelled");
   if (/^The media engine could not start/.test(detail))
      return result("engine", "AttaCut's media engine couldn't start. Reinstall AttaCut if this keeps happening.");
   if (context.opening) {
      const name = `"${basename(context.opening)}"`;
      if (error?.code === "ENOENT" || /no such file or directory/i.test(detail))
         return result("source-moved", `${name} was moved or changed and can't be found.`);
      if (/still image/i.test(detail)) return result("still-image", `${name} is a still image. AttaCut trims videos, so still images can't be opened.`, false);
      if (
         /not a video AttaCut can read|invalid data found when processing input|moov atom not found|does not contain a video track|no usable video duration/i.test(
            detail
         )
      )
         return result("not-video", `${name} doesn't look like a working video. It may be damaged, incomplete, or in a format AttaCut can't read.`, false);
   }
   if (error?.code === "ETRASH") return result("trash", detail, !error.permanent);
   if (error?.code === "ENOSPC" || /ENOSPC|no space left on device/i.test(detail))
      return result("disk-full", /^There isn't enough free space/.test(detail) ? detail : "The disk is full. Free up some space and try again.");
   if (error?.code === "EBUSY" || /\bEBUSY\b|being used by another process|resource busy/i.test(detail))
      return result("file-busy", `${file} is open in another app. Close it there and try again.`);
   if (error?.code === "EFBIG" || /\bEFBIG\b|file too large/i.test(detail))
      return result(
         "file-too-large",
         /FAT32 drive can't hold/.test(detail) ? detail : "This drive can't hold files over 4 GB. Export to another drive or export shorter clips.",
         false
      );
   if (error?.code === "ENAMETOOLONG" || /ENAMETOOLONG|name too long/i.test(detail))
      return result("path-too-long", "The file name or folder path is too long. Choose a shorter name or a folder closer to the top of the drive.", false);
   if (["EACCES", "EPERM"].includes(error?.code ?? "") || /\bEACCES\b|\bEPERM\b|permission denied|access is denied/i.test(detail))
      return result(
         "permission",
         process.platform === "win32" && path
            ? `AttaCut couldn't ${context.output ? "write" : "open"} ${file}. Close it if it's open in another app, or check the ${context.output ? "folder" : "file"}'s permissions.`
            : "AttaCut doesn't have permission for that. Check the file or folder's permissions and try again."
      );
   if (/^The original file changed\./.test(detail)) return result("source-changed", detail, false);
   // Locating the original updates the open source in place, so a retry reads it again.
   if (/^The original file was moved or deleted\./.test(detail)) return result("source-moved", detail);
   if (/^The original .+ is in the (Recycle Bin|Trash)/.test(detail)) return result("trash", detail, false);
   if (error?.code === "EIO" || /\bEIO\b|input\/output error|Error opening input file|device (is )?not (ready|connected)/i.test(detail))
      return result("source-missing", "AttaCut can't read the video anymore. If its drive was disconnected, reconnect it and try again.");
   if (error?.code === "ENOENT" && context.output)
      return result("folder-missing", "The output folder was moved or deleted while exporting. Choose a folder and export again.");
   if (error?.name === "ZodError" || /^Invalid application request\./.test(detail))
      return result("invalid-request", "This request is no longer valid. Reopen the panel and try again.", false);
   if (/net::ERR_|ENOTFOUND|ERR_CONNECTION_|ERR_INTERNET_|\bETIMEDOUT\b|network timeout/i.test(detail))
      return result("network", "AttaCut couldn't reach the internet. Check your connection and try again.");
   if (/exported frame count does not match|moved or dropped a video frame/.test(detail))
      return result("media", "The export came out with missing or extra frames, so nothing was saved. This part of the video may be damaged.", false);
   const permanent = /No output was published|No video frames were produced|unsupported|Reopen the source video/i.test(detail);
   return result(permanent ? "media" : "unknown", detail, !permanent);
}
