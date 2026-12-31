import { audioStreams } from "../shared/media";
import type { ContainerChoice } from "../shared/export-format";
import type { ChapterMark } from "./media/mux.ts";
import { randomUUID } from "node:crypto";
import { access, constants, mkdir, statfs } from "node:fs/promises";
import { statOrNull } from "./files";
import { extname, join, resolve } from "node:path";
import type {
   AnalyzeRequest,
   Clip,
   DestinationConflict,
   ExportApproval,
   ExportDestinations,
   ExportJob,
   ExportPlan,
   PlanRequest,
   CutReport,
   ExportStage,
} from "../shared/types.ts";
import { analyzeRequestSchema, exportExtensionFor, planRequestSchema } from "../shared/types.ts";
import { analyzeCut, exportCuts, makeCuts, publishCuts } from "./media/cut.ts";
import type { CutAnalysis } from "./media/cut.ts";
import type { ProbedSource } from "./media/probe.ts";
import { hasSnapshot } from "./media/probe.ts";
import { protectSource } from "./media/publish.ts";
import { replacementRoute } from "./media/trash.ts";
import { windowsShell } from "./windows-shell.ts";
import { onFatDrive } from "./media/file-system.ts";
import { duplicateNames, filenameError, outputFilename } from "../shared/filename";
import { substantialEncoding } from "../shared/export-policy";
import { waitForWork } from "./media/shared-work";
import { EarlyExport } from "./early-export";
import { appFailure } from "./failure";
import { recordDiagnostic } from "./diagnostics";
import { keepPrivate, log } from "./app-log";

interface OutputSettings {
   audioTracks: number[];
   excludedStreams: number[];
   lossless: boolean;
   container: ContainerChoice;
}
interface StoredPlan {
   plan: ExportPlan;
   source: ProbedSource;
   analyses: Map<string, CutAnalysis[]>;
   output: OutputSettings;
   chapters: ChapterMark[] | undefined;
   approval?: ExportApproval;
   /** Outputs already under way when the export was started, by plan item. */
   early?: Map<string, EarlyExport>;
}
/** Each report carries every file of the job, so progress alone is sent about as often as a bar visibly moves. */
const progressMs = 50;
/** Early exports are thrown away when the panel closes, so they never write more than this. */
const earlyBytes = 512 * 1024 ** 2;
export class ExportService {
   private plans = new Map<string, StoredPlan>();
   private analyses = new Map<string, Promise<CutAnalysis>>();
   private analysisController = new AbortController();
   private inspectionController = new AbortController();
   private controller: AbortController | null = null;
   private job: ExportJob | null = null;
   private runningPlan: StoredPlan | null = null;
   private completion: Promise<void> = Promise.resolve();
   private early = new Map<string, EarlyExport>();
   private readonly discarded = new Set<Promise<void>>();
   private preparation = 0;
   private readonly emit: (job: ExportJob) => void;
   private readonly beforeItem: ((signal: AbortSignal) => Promise<void>) | undefined;
   private readonly retain: ((source: ProbedSource) => () => void) | undefined;
   private hold: (() => void) | null = null;
   private reported = 0;
   /** `retain` keeps the source's snapshot alive while a job reads it, even after the editor moves on. */
   constructor(emit: (job: ExportJob) => void, beforeItem?: (signal: AbortSignal) => Promise<void>, retain?: (source: ProbedSource) => () => void) {
      this.emit = emit;
      this.beforeItem = beforeItem;
      this.retain = retain;
   }
   cancelAnalysis(): void {
      this.inspectionController.abort();
      this.inspectionController = new AbortController();
   }
   cancelPlanning(): void {
      this.cancelAnalysis();
      this.discardEarly();
      this.analysisController.abort();
      this.analysisController = new AbortController();
      this.analyses.clear();
      this.plans.clear();
   }
   get running(): boolean {
      return this.job?.running ?? false;
   }
   get current(): ExportJob | null {
      return this.job;
   }
   private async cut(
      source: ProbedSource,
      clip: Clip,
      output: OutputSettings,
      extension: string,
      mode: "separate" | "combined",
      signal: AbortSignal
   ): Promise<CutAnalysis> {
      signal.throwIfAborted();
      const { audioTracks, excludedStreams, lossless } = output;
      const key = JSON.stringify([source.id, source.size, source.modified, clip.start, clip.end, audioTracks, excludedStreams, lossless, extension, mode]);
      let pending = this.analyses.get(key);
      if (!pending) {
         pending = analyzeCut(source, clip, signal, {
            audioTracks,
            excludedStreams,
            lossless,
            extension,
            combined: mode === "combined",
         }).catch((error: unknown) => {
            if (this.analyses.get(key) === pending) this.analyses.delete(key);
            throw error;
         });
         if (this.analyses.size >= 500) this.analyses.delete(this.analyses.keys().next().value!);
         this.analyses.set(key, pending);
      }
      const cached = await pending;
      return { ...cached, clip: { ...cached.clip, id: clip.id, color: clip.color } };
   }
   private async analyze(source: ProbedSource, request: AnalyzeRequest, signal = this.analysisController.signal): Promise<CutAnalysis[]> {
      const settings = analyzeRequestSchema.parse(request);
      const output = outputSettings(source, settings);
      const sorted = settings.items.map((item) => ({ clip: { ...item.clip }, container: item.container })).sort((a, b) => a.clip.start - b.clip.start);
      const parts: typeof sorted = [];
      for (const part of sorted) {
         const previous = parts.at(-1);
         // Only remove shared boundaries. Even a small gap is selected content to omit.
         if (settings.mode === "combined" && previous?.clip.end === part.clip.start) previous.clip.end = part.clip.end;
         else parts.push(part);
      }
      const extensionFor = (part: (typeof parts)[number]) =>
         settings.mode === "combined"
            ? exportExtensionFor(source, part.clip, { separate: false, unchanged: false, container: output.container })
            : exportExtensionFor(source, part.clip, {
                 separate: true,
                 unchanged: unchangedOutput(source, output),
                 container: part.container ?? output.container,
              });
      // Lossless cuts widen. When one reaches back into the cut before it, both become one piece with the gap between
      // them, as starting later would lose selected footage.
      if (settings.mode === "combined" && output.lossless) {
         const results: CutAnalysis[] = [];
         let joined: (typeof parts)[number] | undefined;
         for (const part of parts) {
            const previous = results.at(-1);
            const analyze = (piece: typeof part) => this.cut(source, piece.clip, output, extensionFor(piece), settings.mode, signal);
            const cut = await analyze(part);
            const reaches = previous && previous.method !== "unsupported" && cut.method !== "unsupported" && cut.clip.start <= previous.clip.end;
            if (joined && reaches) {
               joined = { ...joined, clip: { ...joined.clip, end: part.clip.end } };
               results[results.length - 1] = await analyze(joined);
            } else {
               joined = part;
               results.push(cut);
            }
         }
         signal.throwIfAborted();
         return results;
      }
      const results = await mapConcurrent(parts, (part) => this.cut(source, part.clip, output, extensionFor(part), settings.mode, signal), 2);
      signal.throwIfAborted();
      return results;
   }
   async inspect(source: ProbedSource, request: AnalyzeRequest): Promise<CutReport[]> {
      const work = this.analyze(source, request);
      return (await waitForWork(work, this.inspectionController.signal)).map(({ clip, method, encodedSeconds, message, changes, streams }) => ({
         clip,
         method,
         encodedSeconds,
         message,
         ...(changes ? { changes } : {}),
         ...(streams ? { streams } : {}),
      }));
   }
   /** Per-item destination conflicts; the renderer never reconstructs export naming itself. */
   async checkDestinations(source: ProbedSource, request: PlanRequest): Promise<ExportDestinations> {
      const settings = planRequestSchema.parse(request);
      const directoryPath = resolve(settings.directory);
      const names = outputNames(source, settings);
      const conflictFor = async (path: string): Promise<Omit<DestinationConflict, "clipId">> => {
         const replacing = await protectSource(source.path, path, true, hasSnapshot(source));
         if (!replacing && !(await exists(path))) return { conflict: null, danger: false, source: false };
         const { problem } = await replacementRoute(path);
         if (problem) return { conflict: problem.message, danger: true, source: replacing };
         return { conflict: replacing ? "Will replace the source video" : "Will replace an existing file", danger: replacing, source: replacing };
      };
      if (settings.mode === "combined") return { items: [{ clipId: null, ...(await conflictFor(join(directoryPath, names[0]!))) }] };
      const sorted = [...settings.items].sort((a, b) => a.clip.start - b.clip.start);
      const items = await mapConcurrent(sorted, (item, index) =>
         conflictFor(join(directoryPath, names[index]!)).then((conflict) => ({ clipId: item.clip.id, ...conflict }))
      );
      return { items };
   }
   async plan(source: ProbedSource, request: PlanRequest): Promise<ExportPlan> {
      windowsShell.warm();
      const settings = planRequestSchema.parse(request);
      const signal = this.analysisController.signal;
      const output = outputSettings(source, settings);
      const directoryPath = resolve(settings.directory);
      const directory = await statOrNull(directoryPath).catch((error: Error) => {
         throw new Error(`Cannot access the output folder: ${error.message}`);
      });
      if (directory && !directory.isDirectory()) throw new Error("Choose an output folder, not a file.");
      if (directory) await access(directoryPath, constants.W_OK);
      const names = outputNames(source, settings);
      const itemNames = settings.mode === "combined" ? outputNames(source, { ...settings, mode: "separate" }) : names;
      // The panel blocks collisions live; planning also rejects stale or direct IPC requests.
      if (settings.mode === "separate" && duplicateNames(names).size) throw new Error("Some clips export to the same file name. Give each clip its own name.");
      const cuts = await this.analyze(source, settings, signal);
      const chapters = settings.mode === "combined" && settings.clipChapters ? clipChapters(settings.items, cuts) : undefined;
      const analyses = new Map<string, CutAnalysis[]>();
      const items = [];
      for (const [index, analysis] of cuts.entries()) {
         const name = itemNames[index]!;
         const id = randomUUID();
         analyses.set(id, [analysis]);
         items.push({
            id,
            clip: analysis.clip,
            outputPath: join(directoryPath, name),
            name,
            method: analysis.method,
            encodedSeconds: analysis.encodedSeconds,
            message: analysis.message,
            changes: analysis.changes ?? [],
            streams: analysis.streams ?? [],
            duration: analysis.clip.end - analysis.clip.start,
         });
      }
      if (settings.mode === "combined") {
         const name = names[0]!;
         const first = items[0]!;
         const unsupported = cuts.filter((cut) => cut.method === "unsupported");
         const seen = new Set<string>();
         const combined = {
            ...first,
            name,
            outputPath: join(directoryPath, name),
            method: unsupported.length ? ("unsupported" as const) : cuts.some((cut) => cut.method === "boundary") ? ("boundary" as const) : ("copy" as const),
            message: [...new Set(cuts.map((cut) => cut.message))].join(" "),
            changes: [...new Set(cuts.flatMap((cut) => cut.changes ?? []))],
            streams: cuts
               .flatMap((cut) => cut.streams ?? [])
               .filter(({ index, action }) => {
                  const key = `${index}:${action}`;
                  return !seen.has(key) && !!seen.add(key);
               }),
            duration: cuts.reduce((sum, cut) => sum + cut.clip.end - cut.clip.start, 0),
            encodedSeconds: cuts.reduce((sum, cut) => sum + cut.encodedSeconds, 0),
         };
         analyses.clear();
         analyses.set(first.id, cuts);
         items.splice(0, items.length, combined);
      }
      const destinations = await mapConcurrent(items, async (item) => ({
         source: await protectSource(source.path, item.outputPath, true, hasSnapshot(source)),
         exists: await exists(item.outputPath),
      }));
      let sourcePath: string | null = null;
      const existingPaths: string[] = [];
      items.forEach((item, index) => {
         if (destinations[index]!.source) sourcePath = item.outputPath;
         if (destinations[index]!.exists) existingPaths.push(item.outputPath);
      });
      const routes = await mapConcurrent(existingPaths, replacementRoute);
      const plan: ExportPlan = {
         id: randomUUID(),
         sourceId: source.id,
         directory: directoryPath,
         items,
         mode: settings.mode,
         directoryMissing: !directory,
         existingPaths,
         backupPaths: existingPaths.filter((_, index) => routes[index]!.copies && !routes[index]!.problem),
         problem: routes.find(({ problem }) => problem)?.problem?.message ?? null,
         sourcePath,
      };
      signal.throwIfAborted();
      if (this.plans.size >= 20) this.plans.delete(this.plans.keys().next().value!);
      this.plans.set(plan.id, { plan, source, analyses, output, chapters });
      return plan;
   }
   /**
    * Makes the files of a request ahead of time, so pressing Export only has to save them. They stay in work
    * folders until `start` takes them over. Files an earlier call began are kept when they still match.
    */
   async prepare(source: ProbedSource, request: PlanRequest): Promise<void> {
      const preparation = ++this.preparation;
      if (this.running) return;
      const plan = await this.plan(source, request);
      const stored = this.plans.get(plan.id)!;
      this.plans.delete(plan.id);
      if (preparation !== this.preparation || this.running) return;
      const wanted = new Map<string, () => EarlyExport>();
      let bytes = 0;
      if (!plan.directoryMissing)
         for (const item of plan.items) {
            bytes += outputBytes(source, item.duration);
            if (item.method === "unsupported" || item.outputPath === plan.sourcePath || substantialEncoding(item) || bytes > earlyBytes) break;
            wanted.set(earlyKey(stored, item), () => this.makeEarly(stored, item));
         }
      for (const [key, early] of this.early) if (!wanted.has(key)) this.discard(key, early);
      const added: EarlyExport[] = [];
      for (const [key, make] of wanted)
         if (!this.early.has(key)) {
            const early = make();
            this.early.set(key, early);
            added.push(early);
         }
      for (const early of added) await early.start();
   }
   /** Stops early exports and deletes what they made. */
   discardEarly(): void {
      this.preparation++;
      for (const [key, early] of this.early) this.discard(key, early);
   }
   private discard(key: string, early: EarlyExport): void {
      this.early.delete(key);
      early.cancel();
      const gone: Promise<void> = early.idle().then(() => void this.discarded.delete(gone));
      this.discarded.add(gone);
   }
   private makeEarly({ source, plan, analyses, output, chapters }: StoredPlan, item: ExportPlan["items"][number]): EarlyExport {
      // Nobody asked for a file yet, so none may show up. Where a folder can't be hidden, the export waits for the button.
      const target = { directory: plan.directory, extension: extname(item.outputPath).toLowerCase(), hidden: true };
      return new EarlyExport(async (options, finish) => {
         const release = this.retain?.(source);
         try {
            await assertSpaceFor(source, item, plan.directory);
            await makeCuts(source, analyses.get(item.id)!, target, { ...options, ...cutSettings(output, chapters) }, finish);
         } finally {
            release?.();
         }
      });
   }
   start(planId: string, approval: ExportApproval = {}): ExportJob {
      if (this.running) throw new Error("An export is already running.");
      const stored = this.plans.get(planId);
      if (!stored) throw new Error("The export plan expired. Review the clips again.");
      if (stored.plan.directoryMissing && !approval.createDirectory) throw new Error("Confirm creating the output folder before exporting.");
      if (stored.plan.existingPaths.length && !approval.overwrite) throw new Error("Confirm replacing the existing files before exporting.");
      if (stored.plan.sourcePath && !approval.replaceSource) throw new Error("Confirm replacing the source video before exporting.");
      if (stored.plan.items.some((item) => item.changes?.length) && !approval.mediaChanges)
         throw new Error("Confirm the changes to preserved media before exporting.");
      if (stored.plan.items.some(substantialEncoding) && !approval.substantialEncoding)
         throw new Error("Confirm re-encoding a substantial part of the video before exporting.");
      if (stored.plan.items.some((item) => item.method === "unsupported")) throw new Error("Some clips cannot be exported with these boundaries.");
      this.hold?.();
      this.hold = null;
      stored.early = new Map();
      for (const item of stored.plan.items) {
         const key = earlyKey(stored, item);
         const early = this.early.get(key);
         if (early) stored.early.set(item.id, early);
         this.early.delete(key);
      }
      this.discardEarly();
      this.runningPlan = stored;
      stored.approval = approval;
      this.job = {
         id: randomUUID(),
         sourceId: stored.source.id,
         replacesSource: !!stored.plan.sourcePath,
         directory: stored.plan.directory,
         running: true,
         items: stored.plan.items.map((item) => ({
            id: item.id,
            name: item.name,
            outputPath: item.outputPath,
            status: "queued",
            progress: 0,
            duration: item.duration ?? item.clip.end - item.clip.start,
            // Combined outputs span many cuts, so a source range would mislabel them.
            ...(stored.plan.mode === "separate" ? { start: item.clip.start, end: item.clip.end } : {}),
            error: null,
         })),
      };
      for (const item of this.job.items) keepPrivate(item.outputPath, "export");
      this.controller = new AbortController();
      this.completion = this.run();
      return structuredClone(this.job);
   }
   cancel(): void {
      this.controller?.abort();
   }
   async waitForIdle(): Promise<void> {
      await Promise.all([this.completion, ...this.discarded]);
   }
   retry(jobId: string): ExportJob {
      if (!this.job || this.job.id !== jobId || this.running) throw new Error("This export cannot be retried now.");
      if (!this.job.items.some((item) => item.status !== "completed" && item.failure?.retryable !== false))
         throw new Error("Change the cuts or options before exporting these files again.");
      for (const item of this.job.items)
         if (item.status !== "completed" && item.failure?.retryable !== false) {
            item.status = "queued";
            item.error = null;
            item.progress = 0;
            delete item.failure;
            delete item.stage;
         }
      this.job.running = true;
      this.controller = new AbortController();
      this.completion = this.run();
      return structuredClone(this.job);
   }
   private report(job: ExportJob): void {
      this.reported = performance.now();
      this.emit(structuredClone(job));
   }
   private async run(): Promise<void> {
      const job = this.job!;
      const stored = this.runningPlan!;
      const signal = this.controller!.signal;
      this.hold ??= this.retain?.(stored.source) ?? null;
      try {
         await this.runItems(job, stored, signal);
      } finally {
         // A retry reads the same snapshot, so it stays while any file can still be retried.
         if (!job.items.some((item) => item.status !== "completed" && item.failure?.retryable !== false)) {
            this.hold?.();
            this.hold = null;
         }
         for (const early of stored.early?.values() ?? []) early.cancel();
         await Promise.all([...(stored.early?.values() ?? [])].map((early) => early.idle()));
         delete stored.early;
         job.running = false;
         this.report(job);
      }
   }
   private async runItems(job: ExportJob, stored: StoredPlan, signal: AbortSignal): Promise<void> {
      // Replacements run last, the source itself after everything else: no other file
      // waits on a name that has already changed.
      const rank = (item: ExportJob["items"][number]) =>
         item.outputPath === stored.plan.sourcePath ? 2 : stored.plan.existingPaths.includes(item.outputPath) ? 1 : 0;
      const queued = job.items.filter((item) => item.status === "queued").length;
      log(
         `export: ${queued} of ${job.items.length} ${stored.plan.mode} output${job.items.length === 1 ? "" : "s"}, container ${stored.output.container}, ${stored.output.audioTracks.length} audio track${stored.output.audioTracks.length === 1 ? "" : "s"}${stored.output.lossless ? ", lossless" : ""}${stored.output.excludedStreams.length ? `, ${stored.output.excludedStreams.length} streams left out` : ""}`
      );
      for (const item of [...job.items].sort((a, b) => rank(a) - rank(b))) {
         const position = job.items.indexOf(item);
         if (item.status !== "queued") continue;
         if (signal.aborted) {
            item.status = "cancelled";
            continue;
         }
         item.status = "running";
         let recordedStage: ExportStage | undefined;
         let stageStarted = performance.now();
         const finishStage = (outcome: "ok" | ReturnType<typeof appFailure>["code"] = "ok") => {
            if (recordedStage) recordDiagnostic("export:stage", performance.now() - stageStarted, outcome, recordedStage);
         };
         const itemStarted = performance.now();
         this.report(job);
         try {
            await this.beforeItem?.(signal);
            signal.throwIfAborted();
            if (stored.approval?.createDirectory) await mkdir(stored.plan.directory, { recursive: true });
            await protectSource(
               stored.source.path,
               item.outputPath,
               !!stored.approval?.replaceSource && item.outputPath === stored.plan.sourcePath,
               hasSnapshot(stored.source)
            );
            // Refuse before encoding anything: these checks fail the same way after minutes of work.
            const route = (await exists(item.outputPath)) ? await replacementRoute(item.outputPath) : null;
            if (route?.problem) throw route.problem;
            // Copying the old file off its drive can take longer than the export, so it gets half of the bar.
            const share = route?.copies ? 0.5 : 1;
            const advance = (value: number) => {
               item.progress = Math.max(item.progress, Math.min(0.99, value));
               if (performance.now() - this.reported >= progressMs) this.report(job);
            };
            await assertSpaceFor(stored.source, item, stored.plan.directory);
            const cuts = stored.analyses.get(item.id)!;
            const options = {
               onStage: (stage: ExportStage) => {
                  if (stage === recordedStage) return;
                  finishStage();
                  recordedStage = stage;
                  stageStarted = performance.now();
                  item.stage = stage;
                  this.report(job);
               },
               signal,
               ...cutSettings(stored.output, stored.chapters),
               overwrite: !!stored.approval?.overwrite && stored.plan.existingPaths.includes(item.outputPath),
               replaceSource: !!stored.approval?.replaceSource && item.outputPath === stored.plan.sourcePath,
               onProgress: (value: number) => advance(value * share),
               onBackup: (value: number) => advance(share + value * (1 - share)),
            };
            const early = stored.early?.get(item.id);
            const saved = await early?.publish((output) => publishCuts(stored.source, output, item.outputPath, options), options, signal);
            if (!saved) await exportCuts(stored.source, cuts, item.outputPath, options);
            item.status = "completed";
            item.progress = 1;
         } catch (error) {
            item.status = signal.aborted ? "cancelled" : "failed";
            item.error = error instanceof Error ? error.message : String(error);
            item.failure = appFailure(error, { output: item.outputPath });
         }
         finishStage(item.status === "cancelled" ? "cancelled" : (item.failure?.code ?? "ok"));
         const cuts = stored.analyses.get(item.id) ?? [];
         const methods = [...new Set(cuts.map((cut) => cut.method))].join("+");
         const encoded = cuts.reduce((sum, cut) => sum + cut.encodedSeconds, 0);
         log(
            `export: item ${position + 1} ${item.status} in ${((performance.now() - itemStarted) / 1000).toFixed(1)}s (${cuts.length} cut${cuts.length === 1 ? "" : "s"}, ${methods || "no plan"}, ${encoded.toFixed(2)}s encoded)${item.failure ? ` at ${item.stage ?? "start"}, ${item.failure.code}: ${item.failure.detail}` : ""}`,
            item.status === "failed" ? "error" : "info"
         );
         this.report(job);
      }
   }
}
function cutSettings({ audioTracks, excludedStreams, lossless }: OutputSettings, chapters: ChapterMark[] | undefined) {
   return { audioTracks, excludedStreams, lossless, ...(chapters ? { chapters } : {}) };
}
/** Everything that shapes the file itself. Its name is left out, so it can still change until Export is pressed. */
function earlyKey({ source, plan, analyses, output, chapters }: StoredPlan, item: ExportPlan["items"][number]): string {
   const cuts = analyses.get(item.id)!.map(({ range, spans, execution }) => ({ range, spans, execution }));
   return JSON.stringify([source.id, plan.directory, extname(item.outputPath).toLowerCase(), cuts, cutSettings(output, chapters)]);
}
/** Output size follows the source's bit rate closely enough to plan disk space with. */
function outputBytes(source: ProbedSource, duration = 0): number {
   return source.size && source.duration > 0 ? (source.size * duration) / source.duration : 0;
}
async function assertSpaceFor(source: ProbedSource, item: { name: string; duration?: number | undefined }, directory: string): Promise<void> {
   const space = await statfs(directory).catch(() => null);
   if (!space || !source.size || !(source.duration > 0)) return;
   const needed = outputBytes(source, item.duration);
   const free = space.bavail * space.bsize;
   const size = (bytes: number) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`);
   if (needed > free)
      throw Object.assign(
         new Error(`There isn't enough free space for "${item.name}". It needs about ${size(needed)}, and the drive has ${size(free)} free.`),
         {
            code: "ENOSPC",
         }
      );
   if (needed >= 4 * 1024 ** 3 && (await onFatDrive(directory)))
      throw Object.assign(
         new Error(
            `"${item.name}" would be about ${size(needed)}, and this FAT32 drive can't hold files over 4 GB. Export to another drive or export a shorter clip.`
         ),
         { code: "EFBIG" }
      );
}
function outputSettings(source: ProbedSource, settings: ReturnType<typeof analyzeRequestSchema.parse>): OutputSettings {
   const optional = (stream: ProbedSource["streams"][number]) =>
      ["subtitle", "data", "attachment"].includes(stream.type) || (stream.type === "video" && stream.attachedPicture);
   const excludedStreams = [...new Set(settings.excludedStreams)].sort((a, b) => a - b);
   if (excludedStreams.some((index) => !source.streams.some((stream) => stream.index === index && optional(stream))))
      throw new Error("One or more turned off tracks were not found.");
   return {
      audioTracks: exportAudioTracks(source, settings.audioTracks),
      excludedStreams,
      lossless: settings.lossless,
      container: settings.container,
   };
}
function unchangedOutput(source: ProbedSource, output: OutputSettings): boolean {
   return output.audioTracks.length === audioStreams(source).length && !output.excludedStreams.length;
}
/**
 * One chapter per selected clip on the joined timeline. Adjacent clips join into one cut, so
 * each clip is located inside the cut that contains it and offset by the cuts before it.
 */
export function clipChapters(items: { clip: Clip; name: string }[], cuts: Pick<CutAnalysis, "clip">[]): ChapterMark[] {
   const offsets: number[] = [];
   const total = cuts.reduce((sum, cut, index) => {
      offsets[index] = sum;
      return sum + cut.clip.end - cut.clip.start;
   }, 0);
   return [...items]
      .sort((a, b) => a.clip.start - b.clip.start)
      .flatMap((item) => {
         const index = cuts.findIndex((cut) => item.clip.start < cut.clip.end && item.clip.end > cut.clip.start);
         const cut = cuts[index];
         if (!cut) return [];
         const length = cut.clip.end - cut.clip.start;
         const start = offsets[index]! + Math.min(length, Math.max(0, item.clip.start - cut.clip.start));
         const end = offsets[index]! + Math.min(length, Math.max(0, item.clip.end - cut.clip.start));
         return end > start ? [{ start, end, title: item.name }] : [];
      })
      .map((chapter, index, all) => {
         // Snapped boundaries can leave slivers between neighbours; chapters tile the output.
         const next = all[index + 1];
         return { ...chapter, start: index === 0 ? 0 : chapter.start, end: next ? next.start : total };
      });
}
function exportAudioTracks(source: ProbedSource, selected: number[] | null): number[] {
   const available = audioStreams(source).map((stream) => stream.index);
   const tracks = selected ?? available;
   if (new Set(tracks).size !== tracks.length || tracks.some((index) => !available.includes(index)))
      throw new Error("One or more selected audio tracks were not found.");
   return tracks;
}
function outputNames(source: ProbedSource, request: ReturnType<typeof planRequestSchema.parse>): string[] {
   const outputName = (value: string, extension: string): string => {
      const error = filenameError(value, extension);
      if (error) throw new Error(error);
      return outputFilename(value, extension);
   };
   if (request.mode === "combined") {
      const extension = request.container === "auto" ? source.exportExtension : request.container;
      return [outputName(request.name, extension)];
   }
   const unchanged = unchangedOutput(source, outputSettings(source, request));
   return [...request.items]
      .sort((a, b) => a.clip.start - b.clip.start)
      .map((item) => {
         const extension = exportExtensionFor(source, item.clip, { separate: true, unchanged, container: item.container ?? request.container });
         return outputName(item.name, extension);
      });
}
async function exists(path: string): Promise<boolean> {
   return (await statOrNull(path)) !== null;
}
/** Keep large clip batches from issuing hundreds of filesystem requests at once. */
export async function mapConcurrent<T, R>(items: T[], visit: (item: T, index: number) => Promise<R>, concurrency = 16): Promise<R[]> {
   const results = new Array<R>(items.length);
   let next = 0;
   await Promise.all(
      Array.from({ length: Math.min(concurrency, items.length) }, async () => {
         while (next < items.length) {
            const index = next++;
            results[index] = await visit(items[index]!, index);
         }
      })
   );
   return results;
}
