import { z } from "zod";
import { clipSchema } from "./editing";
import { clipLimit } from "./defaults";
import type { Clip } from "./editing";
import type { AppFailure } from "./failure";
const containerSchema = z.enum(["auto", ".mp4", ".mov", ".mkv", ".webm"]);
const exportItemSchema = z.object({
   clip: clipSchema,
   name: z.string().min(1).max(255),
   /** A separate clip's own format. Omitted follows the request's container. */
   container: containerSchema.optional(),
});
export const planRequestSchema = z.object({
   sourceId: z.string(),
   directory: z.string().min(1),
   items: z.array(exportItemSchema).min(1).max(clipLimit),
   mode: z.enum(["separate", "combined"]).default("separate"),
   audioTracks: z.array(z.number().int().nonnegative()).max(100).nullable().default(null),
   name: z.string().max(255).default("combined"),
   /** "auto" keeps the source container where it is reliable. */
   container: containerSchema.default("auto"),
   /** Subtitle, telemetry, attachment and cover streams the user turned off. Audio uses audioTracks. */
   excludedStreams: z.array(z.number().int().nonnegative()).max(200).default([]),
   /** Combined exports get one chapter per selected clip instead of the source chapters. */
   clipChapters: z.boolean().default(false),
   /** Never encode: cuts move to keyframes and the output is checked packet for packet. */
   lossless: z.boolean().default(false),
});
export type PlanRequest = z.input<typeof planRequestSchema>;
export const exportApprovalSchema = z.object({
   createDirectory: z.boolean().optional(),
   overwrite: z.boolean().optional(),
   replaceSource: z.boolean().optional(),
   substantialEncoding: z.boolean().optional(),
   mediaChanges: z.boolean().optional(),
});
export type ExportApproval = z.infer<typeof exportApprovalSchema>;
/** Media analysis is independent of the destination, so it never receives one. */
export const analyzeRequestSchema = planRequestSchema.omit({ directory: true });
export type AnalyzeRequest = z.input<typeof analyzeRequestSchema>;
export interface StreamAssessment {
   index: number;
   type: string;
   action: "copy" | "trim" | "encode" | "convert" | "omit" | "unsupported";
   reason: string;
}
export interface ExportPlanItem {
   streams?: StreamAssessment[];
   changes?: string[];
   duration?: number;
   id: string;
   clip: Clip;
   outputPath: string;
   name: string;
   method: "copy" | "boundary" | "unsupported";
   encodedSeconds: number;
   message: string;
}
export interface ExportPlan {
   id: string;
   sourceId: string;
   directory: string;
   items: ExportPlanItem[];
   mode: "separate" | "combined";
   directoryMissing: boolean;
   existingPaths: string[];
   /** Existing files on a drive without a trash, which are copied to this computer's trash before they are replaced. */
   backupPaths: string[];
   /** Why a file can't be replaced, like one that no trash can hold. */
   problem: string | null;
   sourcePath: string | null;
}
export interface DestinationConflict {
   /** Clip the conflict belongs to, or null for a combined export's single output. */
   clipId: string | null;
   conflict: string | null;
   /** Conflicts that would destroy the source or another output are dangerous, not just notable. */
   danger: boolean;
   /** The file in the way is the source itself. */
   source: boolean;
}
export interface ExportDestinations {
   items: DestinationConflict[];
}
export type CutReport = Pick<ExportPlanItem, "clip" | "method" | "encodedSeconds" | "message" | "changes" | "duration" | "streams">;
type JobStatus = "queued" | "running" | "completed" | "failed" | "cancelled";
export type ExportStage = "copying" | "encoding" | "checking" | "saving" | "backup";
export interface JobItem {
   stage?: ExportStage;
   duration?: number;
   /** Source range behind this output, so a failure names the cut it came from. */
   start?: number;
   end?: number;
   id: string;
   name: string;
   outputPath: string;
   status: JobStatus;
   progress: number;
   error: string | null;
   failure?: AppFailure;
}
/** A video in the folder that ends in a page an app added. */
export interface EndCardVideo {
   id: string;
   path: string;
   name: string;
}
/** One plan for all chosen videos. `sourcePath` is the open video when its own file is replaced. */
export interface EndCardPlan extends ExportPlan {
   /** Videos whose own file is replaced, also listed in `existingPaths`. */
   originals: string[];
}
/** Data URLs of the last frame that stays and of the end card itself. */
export interface EndCardStills {
   kept: string;
   card: string;
}
/** A finished export a crash left out of place, which the next start put at its destination. */
export interface RecoveredExport {
   path: string;
   name: string;
}
export interface ExportJob {
   id: string;
   /** Null when the files come from several videos. */
   sourceId: string | null;
   replacesSource: boolean;
   directory: string;
   items: JobItem[];
   running: boolean;
}
