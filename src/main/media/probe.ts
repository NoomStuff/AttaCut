import { stat } from "node:fs/promises";
import { basename, dirname, extname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Clock, MediaSource, MediaStream } from "../../shared/types.ts";
import { primaryVideo } from "../../shared/types.ts";
import { lowerBound } from "../../shared/sorted";
import { outputExtension } from "./formats.ts";
import { cachePath, touchCached, writeCached } from "./cache";
import { mediaCore } from "./core.ts";
import { waitForWork } from "./shared-work";
import type { MediaCore } from "./core.ts";

const dictionary = z.record(z.string(), z.string());
const coreStreamSchema = z.object({
   index: z.number(),
   type: z.string(),
   codec: z.string(),
   codecTag: z.string(),
   profile: z.string(),
   timeBase: z.tuple([z.number(), z.number()]),
   startTime: z.number().nullable(),
   startPts: z.number().nullable(),
   duration: z.number().nullable(),
   tags: dictionary,
   disposition: z.record(z.string(), z.number()),
   width: z.number().optional(),
   height: z.number().optional(),
   pixelFormat: z.string().optional(),
   sampleAspectRatio: z.string().optional(),
   frameRate: z.number().optional(),
   colorTransfer: z.string().optional(),
   colorPrimaries: z.string().optional(),
   colorSpace: z.string().optional(),
   colorRange: z.string().optional(),
   chromaLocation: z.string().optional(),
   fieldOrder: z.string().optional(),
   rotation: z.number().optional(),
   videoDelay: z.number().optional(),
   masterDisplay: z.string().optional(),
   maxCll: z.string().optional(),
   dynamicHdr: z.boolean().optional(),
   webCodec: z.string().optional(),
   description: z.string().optional(),
   sampleRate: z.number().optional(),
   channels: z.number().optional(),
   channelLayout: z.string().optional(),
   extradataHash: z.string().optional(),
});
const coreProbeSchema = z.object({
   format: z.string(),
   duration: z.number().nullable(),
   statedDuration: z.number().optional(),
   startTime: z.number().nullable(),
   primaryVideo: z.number(),
   tags: dictionary,
   chapters: z.array(z.object({ start: z.number(), end: z.number(), tags: dictionary })),
   streams: z.array(coreStreamSchema),
});

function streamTitle(tags: Record<string, string> = {}): string {
   const normalized = Object.fromEntries(Object.entries(tags).map(([key, value]) => [key.toLowerCase(), value.trim()]));
   const title = normalized["title"] || normalized["name"];
   if (title) return title;
   const handler = normalized["handler_name"] ?? "";
   return /^(sound|audio|video)handler$/i.test(handler) ? "" : handler;
}
/** The file AttaCut reads: the original, or a snapshot of it that cannot move or change. */
export interface SourceMedia {
   path: string;
   device: number;
   inode: number;
   modified: number;
   kind: "original" | "link" | "clone";
}
export interface ProbedSource extends MediaSource {
   attachmentHashes: Record<number, string>;
   /** Container start in seconds; every source time counts from it. */
   startOffset: number;
   /** The libav demuxer name, which decides muxer-specific export rules. */
   format: string;
   fileIdentity?: { device: number; inode: number };
   media?: SourceMedia;
   times?: { accessed: number; created: number };
   formatTags: Record<string, string>;
}
/** The path every media read uses. Only the original path appears to people. */
export function readPath(source: MediaSource): string {
   return (source as ProbedSource).media?.path ?? source.path;
}
export function hasSnapshot(source: MediaSource): boolean {
   const kind = (source as ProbedSource).media?.kind;
   return !!kind && kind !== "original";
}

function mediaStream(stream: z.infer<typeof coreStreamSchema>, origin: number): MediaStream {
   const channels = stream.channels ?? 0;
   return {
      index: stream.index,
      type: stream.type,
      codec: stream.codec,
      startTime: (stream.startTime ?? origin) - origin,
      sampleRate: stream.sampleRate ?? 0,
      channels,
      // Matroska PCM can omit the layout. Only mono and stereo have an unambiguous default.
      channelLayout: stream.channelLayout || (channels === 1 ? "mono" : channels === 2 ? "stereo" : ""),
      sampleAspectRatio: stream.sampleAspectRatio ?? "",
      title: stream.type === "audio" ? streamTitle(stream.tags) : (stream.tags["title"] ?? ""),
      language: stream.tags["language"] ?? "",
      width: stream.width ?? 0,
      height: stream.height ?? 0,
      pixelFormat: stream.pixelFormat ?? "",
      profile: stream.profile,
      timeBase: `${stream.timeBase[0]}/${stream.timeBase[1]}`,
      frameRate: stream.frameRate ?? 0,
      colorTransfer: stream.colorTransfer ?? "",
      colorPrimaries: stream.colorPrimaries ?? "",
      colorSpace: stream.colorSpace ?? "",
      colorRange: stream.colorRange ?? "",
      chromaLocation: stream.chromaLocation ?? "",
      rotation: stream.rotation ?? 0,
      fieldOrder: stream.fieldOrder ?? "",
      masterDisplay: stream.masterDisplay ?? "",
      maxCll: stream.maxCll ?? "",
      dynamicHdr: stream.dynamicHdr ?? false,
      attachedPicture: stream.disposition["attached_pic"] === 1,
      videoDelay: stream.videoDelay ?? 0,
      ...(stream.webCodec ? { webCodec: stream.webCodec } : {}),
      ...(stream.description ? { description: stream.description } : {}),
      // MP4 stores chapters as a text track.
      ...(stream.type === "data" && stream.codecTag === "text" ? { chapterTrack: true } : {}),
      ...(stream.codecTag === "tmcd" ? { timecodeTrack: true } : {}),
      disposition: stream.disposition,
   };
}

/** Opens a video to edit. */
export async function probeSource(path: string, signal?: AbortSignal): Promise<ProbedSource> {
   const source = await probeFile(path, signal);
   // Still images probe as a one-frame video. Under two frames cannot be trimmed, so refuse at import.
   const { frameRate } = primaryVideo(source)!;
   const frames = frameRate > 0 ? source.duration * frameRate : source.duration < 0.1 ? 1 : Infinity;
   if (frames < 1.5) throw new Error("This file is a still image, not a video.");
   return source;
}

/** Reads a file's streams and clock. `core` lets exports check their outputs, which can be one frame long, on their own engine. */
export async function probeFile(path: string, signal?: AbortSignal, core: MediaCore = mediaCore): Promise<ProbedSource> {
   const fullPath = resolve(path);
   const info = await stat(fullPath);
   if (!info.isFile()) throw new Error("Choose a video file.");
   const result = coreProbeSchema.parse(await core.call("probe", { path: fullPath }, { signal }));
   const duration = result.duration ?? 0;
   if (!Number.isFinite(duration) || duration <= 0) throw new Error("This file has no usable video duration.");
   const { statedDuration } = result;
   const startOffset = result.startTime ?? 0;
   const probedVideo = result.streams.find((stream) => stream.index === result.primaryVideo);
   if (!probedVideo || !probedVideo.width) throw new Error("This file does not contain a video track.");
   const streams = result.streams.map((stream) => mediaStream(stream, startOffset));
   const video = streams.find((stream) => stream.index === probedVideo.index)!;
   const [num, den] = probedVideo.timeBase;
   const clock: Clock = { num, den, origin: Math.round((startOffset * den) / num) };
   const videoStart = (probedVideo.startTime ?? startOffset) - startOffset;
   const id = randomUUID();
   return {
      id,
      primaryVideoIndex: video.index,
      ...(probedVideo.duration && probedVideo.duration > 0
         ? {
              videoInterval: {
                 start: Math.max(0, videoStart),
                 end: Math.min(videoStart + probedVideo.duration, statedDuration === undefined ? Infinity : duration),
              },
           }
         : {}),
      clock,
      path: fullPath,
      name: basename(fullPath),
      directory: dirname(fullPath),
      extension: extname(fullPath),
      exportExtension: outputExtension({ extension: extname(fullPath) }),
      duration,
      ...(statedDuration === undefined ? {} : { statedDuration }),
      size: info.size,
      modified: info.mtimeMs,
      fileIdentity: { device: info.dev, inode: info.ino },
      times: { accessed: info.atimeMs, created: info.birthtimeMs },
      format: result.format,
      formatTags: result.tags,
      attachmentHashes: Object.fromEntries(result.streams.filter((stream) => stream.extradataHash).map((stream) => [stream.index, stream.extradataHash!])),
      streams,
      url: `media://source/${id}`,
      startOffset,
      chapters: result.chapters.map((chapter) => ({
         start: chapter.start - startOffset,
         end: chapter.end - startOffset,
         title: chapter.tags["title"] ?? "",
         tags: chapter.tags,
      })),
   };
}
/** The file being read still holds what was probed. A snapshot only changes through in-place writes. */
export async function assertSourceUnchanged(source: MediaSource): Promise<void> {
   const info = await stat(readPath(source)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") throw new Error("The original file was moved or deleted. Locate it, then export again.");
      throw error;
   });
   const probed = source as ProbedSource;
   const identity = probed.media ?? probed.fileIdentity;
   const modified = probed.media?.modified ?? source.modified;
   if (info.size !== source.size || info.mtimeMs !== modified || (identity && (info.dev !== identity.device || info.ino !== identity.inode)))
      throw new Error("The original file changed. Reopen it before exporting.");
}

/** Every frame of the primary video in source ticks, sorted, with its keyframes. */
export interface FrameIndex {
   frames: Float64Array;
   keys: Float64Array;
}
/** A column of `count` little-endian doubles starting at column `column` of an engine table. */
export function doubles(data: Buffer, column: number, count: number, origin = 0): Float64Array<ArrayBuffer> {
   const start = data.byteOffset + column * count * 8;
   const values = new Float64Array(data.buffer.slice(start, start + count * 8) as ArrayBuffer);
   if (origin) for (let index = 0; index < count; index++) values[index]! -= origin;
   return values;
}
const indexes = new WeakMap<ProbedSource, Promise<FrameIndex>>();
let indexFolder: string | null = null;
/** Containers without a table of contents are read end to end once, and their index is kept here. */
export function configureIndexCache(folder: string): void {
   indexFolder = folder;
}
/**
 * The engine reads MP4 sample tables and Matroska block headers directly and scans packets for other containers,
 * so a missing index is never a reason to fall back to estimates.
 */
export function frameIndex(source: ProbedSource, signal?: AbortSignal): Promise<FrameIndex> {
   let pending = indexes.get(source);
   if (!pending) {
      pending = readIndex(source);
      pending.catch(() => {
         if (indexes.get(source) === pending) indexes.delete(source);
      });
      indexes.set(source, pending);
   }
   return waitForWork(pending, signal);
}
async function readIndex(source: ProbedSource): Promise<FrameIndex> {
   let meta = { count: 0, scanned: false };
   let data: Buffer = Buffer.alloc(0);
   const stored = indexFolder ? cachePath(indexFolder, source, "index", [2, source.primaryVideoIndex]) : null;
   await mediaCore.call(
      "index",
      { path: readPath(source), ...(stored && (await touchCached(stored)) ? { stored } : {}) },
      { onChunk: (chunk) => ((meta = chunk.meta as typeof meta), (data = chunk.data)) }
   );
   if (indexFolder && stored && meta.scanned) void writeCached(indexFolder, stored, [data]);
   const listed = doubles(data, 0, meta.count, source.clock.origin);
   const frames = source.statedDuration === undefined ? listed : listed.subarray(0, lowerBound(listed, sourceEnd(source)));
   const flags = data.subarray((meta.scanned ? 3 : 1) * meta.count * 8);
   return { frames, keys: frames.filter((_, index) => flags[index] === 1) };
}

/** One video packet: times in source ticks. */
export interface PacketPoint {
   pts: number;
   dts: number;
   duration: number;
   key: boolean;
}
/** Packets presented in [from, to], sorted by presentation, from the keyframe before `from` onward. */
export async function packetWindow(source: ProbedSource, from: number, to: number, signal?: AbortSignal): Promise<PacketPoint[]> {
   let meta: { count: number } = { count: 0 };
   let data: Buffer = Buffer.alloc(0);
   const origin = source.clock.origin;
   await mediaCore.call(
      "window",
      { path: readPath(source), stream: source.primaryVideoIndex, from: from + origin, to: to + origin },
      { signal, onChunk: (chunk) => ((meta = chunk.meta as typeof meta), (data = chunk.data)) }
   );
   const { count } = meta;
   const pts = doubles(data, 0, count, origin);
   const dts = doubles(data, 1, count, origin);
   const durations = doubles(data, 2, count);
   return Array.from({ length: count }, (_, i) => ({ pts: pts[i]!, dts: dts[i]!, duration: durations[i]!, key: data[count * 24 + i] === 1 }));
}

/** Source ticks for a time in seconds: the frame showing then, so a round trip through seconds is exact. */
export async function frameAt(source: ProbedSource, seconds: number, signal?: AbortSignal): Promise<number> {
   const { frames } = await frameIndex(source, signal);
   const target = Math.round((seconds * source.clock.den) / source.clock.num);
   if (!frames.length) return target;
   if (target >= sourceEnd(source)) return framesEnd(source, frames);
   const low = lowerBound(frames, target);
   const after = frames[low];
   const before = low > 0 ? frames[low - 1]! : undefined;
   if (after === undefined) return before!;
   if (before === undefined) return after;
   return target - before <= after - target ? before : after;
}

/** The end of the source in ticks: the container's extent, which can run past the last frame. */
export function sourceEnd(source: Pick<MediaSource, "clock" | "duration">): number {
   return Math.round((source.duration * source.clock.den) / source.clock.num);
}
/** The end in ticks with every frame before it. MP4 files with uneven frames can state a length that stops where the last one starts. */
export function framesEnd(source: Pick<MediaSource, "clock" | "duration">, frames: ArrayLike<number>): number {
   return Math.max(sourceEnd(source), (frames[frames.length - 1] ?? 0) + 1);
}
