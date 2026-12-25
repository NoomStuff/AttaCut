import { substantialEncoding } from "../../../shared/export-policy";
import { primaryVideo } from "../../../shared/media";
import type { Clip, CutReport, MediaSource } from "../../../shared/types";
import { coverageChange } from "./exportClips";

export interface ExportNote {
   tone: "info" | "warning" | "problem";
   text: string;
   /** What the exported media loses or gains, highlighted after the text. */
   changes: string;
   topic: "lossless" | "export";
}

const roughly = (seconds: number) => (seconds < 0.1 ? "less than 0.1 seconds" : `~${seconds.toFixed(1)} seconds`);
const capitalized = (text: string) => text[0]!.toUpperCase() + text.slice(1);

/** Names the audio an export leaves out, or null when it keeps every track. */
export function describeLeftOutAudio(total: number, kept: number): string | null {
   if (kept >= total) return null;
   if (kept === 0) return "The export has no sound.";
   return `Leaves out ${total - kept} of ${total} audio tracks.`;
}

/** Tells what an export does to the picture, from the cut reports of its clips. */
export function describeExport({
   source,
   clips,
   reports,
   lossless,
   cropped = false,
   leftOutAudio,
}: {
   source: MediaSource;
   clips: Clip[];
   reports: CutReport[];
   lossless: boolean;
   cropped?: boolean;
   leftOutAudio: string | null;
}): ExportNote {
   const problem = reports.find((report) => report.method === "unsupported");
   if (problem) return { tone: "problem", text: problem.message, changes: "", topic: "export" };
   const mediaChanges = [...new Set(reports.flatMap((report) => report.changes ?? []))];
   const widened = lossless && reports.length ? describeWidening(source, clips, reports) : null;
   const substantial = reports.some(substantialEncoding);
   const encoded = reports.reduce((sum, report) => sum + report.encodedSeconds, 0);
   const [only] = reports;
   const unchanged =
      reports.length === 1 &&
      only?.method === "copy" &&
      Math.abs(only.clip.start) < 0.001 &&
      Math.abs(only.clip.end - source.duration) < 0.001 &&
      !leftOutAudio &&
      !cropped;
   const text = unchanged
      ? "Exporting the video unchanged."
      : only?.method === "crop"
        ? "Cropping re-encodes the video."
        : widened
          ? ""
          : encoded > 0
            ? `${capitalized(roughly(encoded))} near your cuts may be re-encoded.`
            : "Exporting losslessly.";
   return {
      tone: substantial ? "warning" : "info",
      text,
      changes: [widened, cropped && lossless && "The cropped-out parts stay hidden in the file.", ...mediaChanges, leftOutAudio].filter(Boolean).join(" "),
      topic: substantial || mediaChanges.length || leftOutAudio ? "export" : "lossless",
   };
}

function describeWidening(source: MediaSource, clips: Clip[], reports: CutReport[]): string | null {
   const shift = coverageChange(
      clips,
      reports.map((report) => report.clip)
   );
   // Every export rounds cuts to frames, so only report widening larger than that.
   const frameRate = primaryVideo(source)?.frameRate ?? 0;
   const visible = (value: number) => value > Math.max(0.005, frameRate > 0 ? 0.5 / frameRate : 0);
   const seconds = (value: number) => (value < 0.1 ? "less than 0.1 s" : `${value.toFixed(1)} s`);
   const parts = [visible(shift.added) && `adds ${seconds(shift.added)}`, visible(shift.dropped) && `leaves out ${seconds(shift.dropped)}`].filter(Boolean);
   return parts.length ? `To avoid re-encoding, the export ${parts.join(" and ")} around your cuts.` : null;
}
