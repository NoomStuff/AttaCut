import type { DetectedRange, RangeDetection, ScrubAudio, SourceFileStatus } from "../shared/types.ts";
import type { Stats } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { samePath, statOrNull } from "./files";
import { keepPrivate } from "./app-log";
import type { Snapshot, SnapshotStore } from "./media/snapshot.ts";
import { resolveFrameTime } from "../shared/frames.ts";
import { secondsAt } from "../shared/media.ts";
import { frameIndex, readPath } from "./media/probe.ts";
import type { FrameIndex, ProbedSource } from "./media/probe.ts";
import { SourceProbe } from "./source-probe";
import { extractScrubPcm, scrubChunkSeconds } from "./media/scrub-audio.ts";
import { extractWaveform } from "./media/waveform.ts";
import type { WaveformChunk, WaveformResult } from "./media/waveform.ts";
import { detectEndCard } from "./media/end-card";
import { detectBlack, detectSceneCuts, detectSilence } from "./media/scenes";
import { mediaCore } from "./media/core.ts";
import { badRequest, streamOperation } from "./media/serve.ts";
import { skimLimit } from "../shared/media.ts";

/** Keeps a source's snapshot alive while the session or an export still reads it. */
class Protection {
   private leases = 1;
   private releaseSnapshot: (() => void) | null = null;
   private readonly store: SnapshotStore;
   constructor(store: SnapshotStore) {
      this.store = store;
   }
   get active(): boolean {
      return this.leases > 0;
   }
   adopt(snapshot: Snapshot): void {
      this.releaseSnapshot = this.store.retain(snapshot);
   }
   lease(): () => void {
      this.leases++;
      let done = false;
      return () => {
         if (done) return;
         done = true;
         this.drop();
      };
   }
   drop(): void {
      if (--this.leases > 0) return;
      this.releaseSnapshot?.();
      this.releaseSnapshot = null;
   }
}

function sameFile(info: Stats, source: ProbedSource): boolean {
   const identity = source.fileIdentity;
   return (
      info.isFile() &&
      info.size === source.size &&
      info.mtimeMs === source.modified &&
      (!identity || (info.dev === identity.device && info.ino === identity.inode))
   );
}

/** Owns the active source. Export plans retain their own immutable source reference. */
export class SourceSession {
   private readonly probe: SourceProbe;
   private readonly waveformFolder: string;
   private source: ProbedSource | null = null;
   private opening = new AbortController();
   private lifetime = new AbortController();
   private scrub = new AbortController();
   private pcm: { key: string; value: Promise<ScrubAudio | null> } | null = null;
   private detection: { requestId: string; controller: AbortController } | null = null;
   private wave = new AbortController();
   private waveRequest: string | null = null;
   private waveJobs = new Set<Promise<WaveformResult | null>>();
   private readonly snapshots: SnapshotStore | null;
   private readonly protections = new WeakMap<ProbedSource, Protection>();
   private watcher: ReturnType<typeof setInterval> | null = null;
   private fileStatus: SourceFileStatus | null = null;
   private checking = false;
   private readonly onFileStatus: (status: SourceFileStatus) => void;
   constructor(waveformFolder: string, probe = new SourceProbe(), files: { snapshots?: SnapshotStore; onStatus?: (status: SourceFileStatus) => void } = {}) {
      this.waveformFolder = waveformFolder;
      this.probe = probe;
      this.snapshots = files.snapshots ?? null;
      this.onFileStatus = files.onStatus ?? (() => undefined);
   }
   get signal(): AbortSignal {
      return this.lifetime.signal;
   }
   get current(): ProbedSource | null {
      return this.source;
   }
   get(id: string): ProbedSource {
      if (!this.source || this.source.id !== id) throw new Error("Reopen the source video.");
      return this.source;
   }
   cancelOpening(): void {
      this.opening.abort();
   }
   async open(path: string, validate?: (source: ProbedSource) => void | Promise<void>): Promise<ProbedSource> {
      this.opening.abort();
      const controller = new AbortController();
      this.opening = controller;
      const source = await this.probe.open(path, controller.signal);
      controller.signal.throwIfAborted();
      await validate?.(source);
      controller.signal.throwIfAborted();
      this.release();
      this.source = source;
      await this.protect(source);
      this.watch(source);
      // The frame index is ready before the first seek in nearly every file.
      void frameIndex(source, this.signal).catch(() => undefined);
      return source;
   }
   /** Every frame and keyframe time in source ticks, for the renderer to resolve frames locally. */
   async frames(id: string): Promise<FrameIndex> {
      const source = this.get(id);
      const index = await frameIndex(source, this.signal);
      this.signal.throwIfAborted();
      return index;
   }
   private async frameTimes(id: string, times: number[]): Promise<number[]> {
      const source = this.get(id);
      const { frames } = await this.frames(id);
      const seconds = Array.from(frames, (ticks) => secondsAt(source.clock, ticks));
      return times.map((time) => resolveFrameTime(seconds, time, source.duration));
   }
   async autoDetectCuts(id: string, requestId: string, threshold: number): Promise<number[]> {
      const source = this.get(id);
      return this.scan(requestId, (signal) => detectSceneCuts(source, threshold, signal));
   }
   /** Removal ranges land on the nearest source frames, like any committed boundary. */
   async detectRanges(id: string, requestId: string, detection: RangeDetection): Promise<DetectedRange[]> {
      const source = this.get(id);
      return this.scan(requestId, async (signal) => {
         const ranges =
            detection.kind === "silence"
               ? await detectSilence(source, detection.audioIndex, detection.noise, detection.minimum, signal)
               : await detectBlack(source, detection.minimum, signal);
         if (!ranges.length) return ranges;
         const [first = 0, ...times] = await this.frameTimes(id, [0, ...ranges.flatMap((range) => [range.start, range.end])]);
         signal.throwIfAborted();
         const snapped: DetectedRange[] = [];
         for (let index = 0; index < ranges.length; index++) {
            // A range that starts on the first picture also covers the lead-in before it.
            const start = times[index * 2]! <= first ? 0 : times[index * 2]!;
            const end = times[index * 2 + 1]!;
            if (end <= start) continue;
            const last = snapped.at(-1);
            if (last && start <= last.end) last.end = Math.max(last.end, end);
            else snapped.push({ start, end });
         }
         return snapped;
      });
   }
   /** Scene and range scans share one slot: a new scan replaces the previous one. */
   private async scan<T>(requestId: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
      this.detection?.controller.abort();
      const scan = { requestId, controller: new AbortController() };
      this.detection = scan;
      try {
         return await run(AbortSignal.any([this.signal, scan.controller.signal]));
      } finally {
         if (this.detection === scan) this.detection = null;
      }
   }
   /** Runs beside the scans above and stops when the video closes. */
   endCard(id: string): Promise<number | null> {
      return detectEndCard(this.get(id), this.signal);
   }
   cancelDetection(requestId: string): void {
      if (this.detection?.requestId === requestId) this.detection.controller.abort();
   }
   /**
    * `media://video/<id>?from=<ticks>&mode=copy|encode` streams packets for the player's decoder;
    * `media://skim/<id>?times=<ticks>&mode=copy|encode&exact=1&height=<pixels>` streams single pictures for skimming;
    * `media://audio/<id>?from=<seconds>&tracks=<indices>&tempo=<rate>` streams its mixed audio.
    */
   serve(url: URL, request: AbortSignal): Response {
      const source = this.source;
      const id = decodeURIComponent(url.pathname.slice(1));
      if (!source || source.id !== id) return new Response("Reopen the source video.", { status: 404 });
      const signal = AbortSignal.any([request, this.signal]);
      const number = (name: string, fallback: number) => {
         const value = Number(url.searchParams.get(name) ?? fallback);
         return Number.isFinite(value) ? value : fallback;
      };
      const mode = url.searchParams.get("mode") === "encode" ? "encode" : "copy";
      if (url.host === "video") {
         return streamOperation(
            mediaCore,
            "play",
            { path: readPath(source), stream: source.primaryVideoIndex, from: Math.round(number("from", 0)) + source.clock.origin, mode },
            signal
         );
      }
      if (url.host === "skim") {
         const times = (url.searchParams.get("times") ?? "").split(",").filter(Boolean).map(Number);
         if (!times.length || times.length > skimLimit || !times.every(Number.isFinite)) return badRequest("Unsupported times.");
         return streamOperation(
            mediaCore,
            "skim",
            {
               path: readPath(source),
               stream: source.primaryVideoIndex,
               times: times.map((time) => Math.round(time) + source.clock.origin),
               mode,
               exact: url.searchParams.get("exact") === "1",
               maxHeight: Math.max(64, Math.min(1080, Math.round(number("height", 1080)))),
            },
            signal
         );
      }
      if (url.host === "audio") {
         const tracks = (url.searchParams.get("tracks") ?? "").split(",").filter(Boolean).map(Number);
         if (!tracks.length || tracks.some((track) => !source.streams.some((stream) => stream.type === "audio" && stream.index === track)))
            return badRequest("Audio track not found.");
         const tempo = number("tempo", 1);
         if (tempo < 0.25 || tempo > 4) return badRequest("Unsupported speed.");
         return streamOperation(
            mediaCore,
            "pcm",
            { path: readPath(source), tracks, seconds: Math.max(0, number("from", 0)), rate: 48000, layout: "stereo", sampleFormat: "flt", tempo },
            signal
         );
      }
      return new Response("Not found", { status: 404 });
   }
   cancelScrub(): void {
      this.scrub.abort();
      this.pcm = null;
   }
   scrubAudio(id: string, tracks: number[], time: number): Promise<ScrubAudio | null> {
      const source = this.get(id);
      const start = Math.floor(Math.max(0, Math.min(time, source.duration)) / scrubChunkSeconds) * scrubChunkSeconds;
      const key = `${id}:${tracks.join(",")}:${start}`;
      if (this.pcm?.key === key) return this.pcm.value;
      this.cancelScrub();
      this.scrub = new AbortController();
      const value = extractScrubPcm(source, tracks, this.scrub.signal, start).catch((error: unknown) => {
         if (this.pcm?.value === value) this.pcm = null;
         throw error;
      });
      this.pcm = { key, value };
      return value;
   }
   cancelWaveform(requestId?: string): void {
      if (!requestId || requestId === this.waveRequest) this.wave.abort();
   }
   /** One extraction at a time; `onChunk` streams peak ranges as the engine finishes them. */
   startWaveform(id: string, requestId: string, tracks: number[], onChunk: (chunk: WaveformChunk) => void): Promise<WaveformResult | null> {
      const source = this.get(id);
      this.cancelWaveform();
      this.wave = new AbortController();
      this.waveRequest = requestId;
      const signal = this.wave.signal;
      const pending = extractWaveform(
         source,
         tracks,
         AbortSignal.any([signal, this.signal]),
         (chunk) => {
            if (!signal.aborted) onChunk(chunk);
         },
         this.waveformFolder
      );
      this.waveJobs.add(pending);
      const finished = () => {
         this.waveJobs.delete(pending);
      };
      void pending.then(finished, finished);
      return pending;
   }
   async waitForWaveformIdle(): Promise<void> {
      await Promise.allSettled([...this.waveJobs]);
   }
   /** Exports keep reading a source after the editor closes it; this keeps its snapshot until they finish. */
   retainMedia(source: ProbedSource): () => void {
      const protection = this.protections.get(source);
      return protection?.active ? protection.lease() : () => undefined;
   }
   get status(): SourceFileStatus | null {
      return this.fileStatus;
   }
   /** Point the session at the original after it moved. Only a file with the same contents is accepted. */
   async locate(id: string, path: string): Promise<SourceFileStatus> {
      const source = this.get(id);
      const info = await stat(path);
      if (extname(path).toLowerCase() !== source.extension.toLowerCase()) throw new Error(`Choose the original ${source.extension} file.`);
      if (!info.isFile() || info.size !== source.size || info.mtimeMs !== source.modified)
         throw new Error("That's a different file from the one you're editing. Choose the original video.");
      this.follow(source, path, info);
      return this.report(source, "present");
   }
   private async protect(source: ProbedSource): Promise<void> {
      if (!this.snapshots) return;
      const protection = new Protection(this.snapshots);
      this.protections.set(source, protection);
      const original = await statOrNull(source.path).catch(() => null);
      if (!original || !sameFile(original, source)) return;
      const snapshot = await this.snapshots.instant(source.path, original).catch(() => null);
      if (snapshot) this.adopt(source, protection, snapshot);
   }
   private adopt(source: ProbedSource, protection: Protection, snapshot: Snapshot): void {
      protection.adopt(snapshot);
      source.media = { path: snapshot.path, device: snapshot.device, inode: snapshot.inode, modified: snapshot.modified, kind: snapshot.kind };
   }
   private watch(source: ProbedSource): void {
      this.report(source, "present", false);
      this.watcher = setInterval(() => void this.check(source), 2000);
      this.watcher.unref?.();
   }
   private async check(source: ProbedSource): Promise<void> {
      if (this.checking || this.source !== source) return;
      this.checking = true;
      try {
         const info = await statOrNull(source.path).catch(() => null);
         if (this.source !== source) return;
         if (info && sameFile(info, source)) {
            if (this.fileStatus?.state !== "present") this.report(source, "present");
            return;
         }
         if (this.fileStatus?.state !== "present") return;
         const renamed = await this.findRenamed(source);
         if (this.source !== source) return;
         if (renamed) {
            this.follow(source, renamed.path, renamed.info);
            this.report(source, "present");
         } else {
            const intact = await this.snapshotIntact(source);
            if (this.source === source) this.report(source, info ? "changed" : "missing", true, intact);
         }
      } finally {
         this.checking = false;
      }
   }
   /**
    * A rename or a move on the same drive keeps the file's identity, so the edit follows it.
    * Only nearby folders are searched: the source's folder, its parent, and their subfolders.
    * Hidden and system folders are skipped, which also keeps the Recycle Bin and snapshots out.
    */
   private async findRenamed(source: ProbedSource): Promise<{ path: string; info: Stats } | null> {
      if (!source.fileIdentity) return null;
      const extension = source.extension.toLowerCase();
      const visible = (name: string) => !name.startsWith(".") && !name.startsWith("$");
      const listing = async (folder: string) => (await readdir(folder, { withFileTypes: true }).catch(() => [])).filter((entry) => visible(entry.name));
      const nearby = [source.directory, dirname(source.directory)].filter((folder, index, all) => all.indexOf(folder) === index);
      const folders = [...nearby];
      for (const folder of nearby)
         for (const entry of await listing(folder)) if (entry.isDirectory() && folders.length < 64) folders.push(join(folder, entry.name));
      let budget = 5000;
      for (const folder of [...new Set(folders)]) {
         for (const entry of await listing(folder)) {
            if (!entry.isFile() || extname(entry.name).toLowerCase() !== extension) continue;
            if (--budget < 0) return null;
            const path = join(folder, entry.name);
            if (source.media && samePath(path, source.media.path)) continue;
            const info = await stat(path).catch(() => null);
            if (info && sameFile(info, source)) return { path, info };
         }
      }
      return null;
   }
   private follow(source: ProbedSource, path: string, info: Stats): void {
      keepPrivate(path, "video");
      source.path = path;
      source.name = basename(path);
      source.directory = dirname(path);
      source.fileIdentity = { device: info.dev, inode: info.ino };
   }
   /** A hard link shares the original's contents, so a program writing into the file changes the snapshot too. */
   private async snapshotIntact(source: ProbedSource): Promise<boolean> {
      const { media } = source;
      if (!media || media.kind === "original") return false;
      const info = await statOrNull(media.path).catch(() => null);
      return !!info && info.size === source.size && info.mtimeMs === media.modified;
   }
   private report(
      source: ProbedSource,
      state: SourceFileStatus["state"],
      emit = true,
      intact = !!source.media && source.media.kind !== "original"
   ): SourceFileStatus {
      const status: SourceFileStatus = {
         sourceId: source.id,
         state,
         path: source.path,
         name: source.name,
         directory: source.directory,
         protected: intact,
      };
      this.fileStatus = status;
      if (emit) this.onFileStatus(status);
      return status;
   }
   private release(): void {
      if (this.watcher) clearInterval(this.watcher);
      this.watcher = null;
      this.fileStatus = null;
      if (this.source) this.protections.get(this.source)?.drop();
      this.lifetime.abort();
      this.lifetime = new AbortController();
      this.cancelScrub();
      this.cancelWaveform();
      this.source = null;
   }
   close(): void {
      this.opening.abort();
      this.probe.cancelPrefetch();
      this.release();
   }
   /** Close for good: the fresh lifetime release() leaves behind is aborted too. */
   dispose(): void {
      this.close();
      this.lifetime.abort();
   }
}
