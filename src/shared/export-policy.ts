import type { CutReport, ExportApproval, ExportPlan } from "./types";

/** Consent threshold, never a codec or accuracy restriction. */
export function substantialEncoding(item: Pick<CutReport, "clip" | "encodedSeconds" | "duration">): boolean {
   const duration = item.duration ?? item.clip.end - item.clip.start;
   return item.encodedSeconds > 12 || (duration > 12 && item.encodedSeconds > duration * 0.5);
}

export function needsApproval(plan: ExportPlan): boolean {
   return Object.values(approvalFor(plan)).some(Boolean);
}

/** What agreeing to a plan's confirmation allows. */
export function approvalFor(plan: ExportPlan, replacesOriginal = !!plan.sourcePath): ExportApproval {
   return {
      createDirectory: plan.directoryMissing,
      overwrite: plan.existingPaths.length > 0,
      replaceSource: replacesOriginal,
      substantialEncoding: plan.items.some(substantialEncoding),
      mediaChanges: plan.items.some((item) => item.changes?.length),
   };
}
