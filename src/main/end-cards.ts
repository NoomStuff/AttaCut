import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { basename } from "node:path";
import { audioStreams } from "../shared/media";
import { resolveAudioSelection } from "../shared/audio-selection";
import { containerChoices } from "../shared/export-format";
import { applyNamePattern } from "../shared/filename";
import type { EndCardPlan, EndCardStills, EndCardVideo, ExportApproval, ExportJob, JobItem, PlanRequest, Preferences } from "../shared/types";
import { ExportService, mapConcurrent } from "./exports";
import type { EndCardStarts } from "./end-card-starts";
import { appFailure } from "./failure";
import { pathKey } from "./files";
import { mediaCore } from "./media/core";
import { detectEndCard } from "./media/end-card";
import type { ProbedSource } from "./media/probe";
import { fileIdentity, type SourceProbe } from "./source-probe";
import { keepPrivate } from "./app-log";

interface Video {
   id: string;
   source: ProbedSource;
   end: number;
   /** The file as it was found. */
   identity: string;
}
/** What the export panel asks for the video in the editor. The other videos are saved the same way. */
export interface OpenExport {
   path: string;
   request: PlanRequest;
   /** Names the other videos. */
   pattern: string;
}
interface Batch {
   videos: Map<string, Video>;
   open: OpenExport;
   plan: EndCardPlan;
   approval: ExportApproval;
}

const stillLanes = 3;
const planLanes = 4;

/** Cuts the end cards off other videos in the folder. Every file goes through the same detection, plan and checks as the video in the editor. */
export class EndCards {
   private readonly videos = new Map<string, Video>();
   private readonly starts: EndCardStarts;
   private readonly probe: SourceProbe;
   private readonly preferences: () => Preferences;
   private readonly emit: (job: ExportJob) => void;
   private readonly exports = new ExportService((job) => this.report(job));
   private readonly lanes = Array.from({ length: stillLanes }, () => Promise.resolve<unknown>(undefined));
   private lookup = new AbortController();
   private planned: Batch | null = null;
   private planning = 0;
   private batch: Batch | null = null;
   private job: ExportJob | null = null;
   private item: JobItem | null = null;
   private cancelled = false;
   private completion = Promise.resolve();

   constructor(probe: SourceProbe, starts: EndCardStarts, preferences: () => Preferences, emit: (job: ExportJob) => void) {
      this.probe = probe;
      this.starts = starts;
      this.preferences = preferences;
      this.emit = emit;
   }
   get running(): boolean {
      return this.job?.running ?? false;
   }
   get current(): ExportJob | null {
      return this.job;
   }
   /** Null when the video has no end card. `skipCut` also leaves out a video whose trimmed file is already there. */
   async check(path: string, skipCut: boolean): Promise<EndCardVideo | null> {
      const { signal } = this.lookup;
      // The running export takes care of these.
      if (skipCut && this.exporting(path)) return null;
      const identity = fileIdentity(await stat(path));
      const video = this.held(path, identity) ?? (await this.find(path, identity, signal));
      if (!video) return null;
      if (skipCut) {
         const { items } = await this.exports.checkDestinations(video.source, this.request(video));
         if (items.some((item) => item.conflict && !item.source)) return null;
      }
      signal.throwIfAborted();
      // Two checks of one file can run at once. It keeps one id.
      const { id, source } = this.held(path, identity) ?? video;
      if (id === video.id) this.videos.set(id, video);
      return { id, path: source.path, name: source.name };
   }
   private held(path: string, identity: string): Video | undefined {
      return [...this.videos.values()].find((video) => video.identity === identity && pathKey(video.source.path) === pathKey(path));
   }
   private async find(path: string, identity: string, signal: AbortSignal): Promise<Video | null> {
      const known = await this.starts.get(path, identity);
      if (known === null) return null;
      const read = async () => {
         const source = await this.probe.look(path, signal);
         return { source, end: known ?? (await detectEndCard(source, signal)) };
      };
      const { source, end } = await read().catch((error: unknown) => {
         // The error can name the file, and it goes to the log.
         keepPrivate(path, "video");
         throw error;
      });
      if (known === undefined) this.starts.set(path, identity, end);
      if (end === null) return null;
      keepPrivate(source.path, "video");
      return { id: randomUUID(), source, end, identity };
   }
   private exporting(path: string): boolean {
      if (!this.job?.running) return false;
      return this.job.items.some(({ id, status }) => status !== "completed" && pathKey(this.batch?.videos.get(id)?.source.path ?? "") === pathKey(path));
   }
   /** The last frame that stays and the page that goes. */
   async stills(id: string): Promise<EndCardStills> {
      const { source, end } = this.video(id);
      const { signal } = this.lookup;
      const still = async (seconds: number) => {
         const parts: Buffer[] = [];
         await mediaCore.call("thumbnail", { path: source.path, seconds, width: 240 }, { signal, onChunk: ({ data }) => parts.push(Buffer.from(data)) });
         return `data:image/jpeg;base64,${Buffer.concat(parts).toString("base64")}`;
      };
      const work = this.lanes.shift()!.then(async () => ({ kept: await still(end - 0.02), card: await still(end + (source.duration - end) * 0.6) }));
      this.lanes.push(work.catch(() => undefined));
      return work;
   }
   /** Looks at every file first, so replacing anything is asked about before the first one is written. The latest plan is the one that can start. */
   async plan(ids: string[], open: OpenExport): Promise<EndCardPlan> {
      const attempt = ++this.planning;
      const videos = new Map(ids.map((id) => [id, this.video(id)]));
      const failures: unknown[] = [];
      const attempts = await mapConcurrent(
         [...videos.values()],
         (video) => this.exports.plan(video.source, this.request(video, { videos, open })).catch((error: unknown) => void failures.push(error)),
         planLanes
      );
      // One unreadable video fails by itself later, without holding up the others.
      const plans = attempts.flatMap((plan) => plan ?? []);
      if (!plans.length) throw failures[0];
      const outputs = plans.flatMap(({ items }) => items.map(({ outputPath }) => outputPath));
      if (new Set(outputs.map(pathKey)).size < outputs.length)
         throw new Error("Some videos export to the same file name. Add {source} or {n} to the video names.");
      const originals = plans.flatMap(({ sourcePath }) => sourcePath ?? []);
      const existingPaths = plans.flatMap((plan) => plan.existingPaths);
      const sources = new Set([...videos.values()].map(({ source }) => pathKey(source.path)));
      const taken = existingPaths.find((path) => !originals.includes(path) && sources.has(pathKey(path)));
      if (taken) throw new Error(`"${basename(taken)}" would replace another video of this export. Change the video names.`);
      const plan: EndCardPlan = {
         ...plans[0]!,
         id: randomUUID(),
         sourceId: open.request.sourceId,
         items: plans.flatMap(({ items }) => items),
         existingPaths,
         backupPaths: plans.flatMap((plan) => plan.backupPaths),
         sourcePath: originals.find((path) => pathKey(path) === pathKey(open.path)) ?? null,
         originals,
         problem: plans.find(({ problem }) => problem)?.problem ?? null,
      };
      if (attempt === this.planning) this.planned = { videos, open, plan, approval: {} };
      return plan;
   }
   start(planId: string, approval: ExportApproval = {}): ExportJob {
      if (this.running) throw new Error("An export is already running.");
      const batch = this.planned;
      if (batch?.plan.id !== planId) throw new Error("These videos changed. Open the export panel again.");
      const { videos, plan } = batch;
      if (plan.directoryMissing && !approval.createDirectory) throw new Error("Confirm creating the output folder before exporting.");
      if (plan.existingPaths.length && !approval.overwrite) throw new Error("Confirm replacing the existing files before exporting.");
      if (plan.originals.length && !approval.replaceSource) throw new Error("Confirm replacing the original videos before exporting.");
      this.planned = null;
      this.batch = { ...batch, approval };
      this.job = {
         id: randomUUID(),
         sourceId: null,
         replacesSource: !!plan.sourcePath,
         directory: plan.directory,
         running: true,
         items: [...videos.values()].map(({ id, source, end }) => ({
            id,
            name: source.name,
            outputPath: source.path,
            status: "queued",
            progress: 0,
            duration: end,
            error: null,
         })),
      };
      this.completion = this.run();
      return structuredClone(this.job);
   }
   retry(): ExportJob {
      if (!this.job || this.running) throw new Error("This export cannot be retried now.");
      for (const item of this.job.items)
         if (item.status !== "completed" && item.failure?.retryable !== false) {
            Object.assign(item, { status: "queued", error: null, progress: 0 });
            delete item.failure;
            delete item.stage;
         }
      this.job.running = true;
      this.completion = this.run();
      return structuredClone(this.job);
   }
   cancel(): void {
      this.cancelled = true;
      this.exports.cancel();
   }
   /** Stops looking and forgets what was found. A running export keeps its own videos. */
   clear(): void {
      this.lookup.abort();
      this.lookup = new AbortController();
      this.videos.clear();
      this.planned = null;
   }
   async waitForIdle(): Promise<void> {
      await this.completion;
   }
   private video(id: string): Video {
      const video = this.videos.get(id);
      if (!video) throw new Error("These videos changed. Open the export panel again.");
      return video;
   }
   /** What the export panel would ask for after "Cut off end card" in this video. */
   private request({ id, source, end }: Video, batch?: Pick<Batch, "videos" | "open">): PlanRequest {
      const open = batch?.open;
      if (open && pathKey(open.path) === pathKey(source.path)) return { ...open.request, sourceId: source.id };
      const preferences = this.preferences();
      const container = open?.request.container ?? preferences.exportContainer;
      const stem = source.name.slice(0, -source.extension.length);
      const ids = [...(batch?.videos.keys() ?? [id])];
      const context = { source: stem, index: ids.indexOf(id), count: ids.length, start: 0, end, total: source.duration, date: new Date() };
      return {
         sourceId: source.id,
         directory: open?.request.directory ?? (preferences.outputDirectory || source.directory),
         mode: "combined",
         name: applyNamePattern(open?.pattern ?? preferences.combinedNamePattern, context),
         items: [{ clip: { id: "clip", start: 0, end, color: 0 }, name: "Clip 1" }],
         audioTracks: resolveAudioSelection(audioStreams(source), preferences.exportAudio, true),
         container: container !== source.exportExtension && container !== "auto" && containerChoices(source).includes(container) ? container : "auto",
         lossless: open?.request.lossless ?? preferences.exportLossless,
         clipChapters: preferences.exportClipChapters,
      };
   }
   private async run(): Promise<void> {
      const job = this.job!;
      const batch = this.batch!;
      this.cancelled = false;
      for (const item of job.items) {
         if (item.status !== "queued") continue;
         if (this.cancelled) {
            item.status = "cancelled";
            continue;
         }
         this.item = item;
         try {
            const video = batch.videos.get(item.id)!;
            const plan = await this.exports.plan(video.source, this.request(video, batch));
            const added = plan.existingPaths.find((path) => !batch.plan.existingPaths.includes(path));
            if (added) throw new Error(`"${basename(added)}" was added to the folder after you pressed Export. Export again to replace it.`);
            if (this.cancelled) {
               item.status = "cancelled";
               continue;
            }
            this.exports.start(plan.id, batch.approval);
            await this.exports.waitForIdle();
         } catch (error) {
            item.status = "failed";
            item.error = error instanceof Error ? error.message : String(error);
            item.failure = appFailure(error);
         }
      }
      this.item = null;
      job.running = false;
      this.emit(structuredClone(job));
   }
   private report({ items: [made], running }: ExportJob): void {
      if (!this.item || !made) return;
      Object.assign(this.item, made, { id: this.item.id });
      if (running) this.emit(structuredClone(this.job!));
   }
}
