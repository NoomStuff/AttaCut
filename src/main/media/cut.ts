import { dirname, extname, join, resolve } from "node:path";
import type { Clip, ExportPlanItem, StreamAssessment, ExportStage, MediaStream } from "../../shared/types.ts";
import { primaryVideo, secondsAt } from "../../shared/types.ts";
import { fitCrop, sameCrop } from "../../shared/crop.ts";
import type { Crop } from "../../shared/editing.ts";
import { containerFamily, containerRejects, subtitleCodecFor } from "../../shared/export-format.ts";
import { lowerBound } from "../../shared/sorted";
import { copyLargeFile } from "../files.ts";
import { withTemporaryOutput } from "./transaction";
import { exportPublishOptions, publishOutput } from "./publish.ts";
import type { ProbedSource, PacketPoint } from "./probe.ts";
import { assertSourceUnchanged, frameAt, frameIndex, packetWindow, readPath, sourceEnd } from "./probe.ts";
import { MediaCore } from "./core.ts";
import { verifyCut } from "./verify.ts";
import {
   cropEncoderConfig,
   encoderConfig,
   isIntraCodec,
   containerKeepsData,
   isMp4Container,
   movFlags,
   supportsInterlacedEncoding,
   videoTag,
} from "./formats.ts";
import { isLosslessAudio, textSubtitleCodecs } from "./mux.ts";
import type { ChapterMark } from "./mux.ts";

/** A run of the primary video in source ticks, either copied packet for packet or encoded again. */
interface Span {
   start: number;
   end: number;
   encode: boolean;
   /** The keyframe an encoded span decodes from. */
   decodeFrom?: number;
}
export interface CutAnalysis {
   streams?: StreamAssessment[];
   changes?: string[];
   execution: "file-copy" | "remux" | "trim";
   /** The selected clip, its times on the frames the export uses. */
   clip: Clip;
   /** The same range in source ticks: start inclusive, end exclusive. */
   range: { start: number; end: number };
   spans: Span[];
   method: ExportPlanItem["method"];
   encodedSeconds: number;
   message: string;
   frameCount?: number;
   /** Longest frame near the cuts, in ticks, which bounds how far the output's length can differ. */
   frameDuration?: number;
   /** Frames to compare with the source after export, in source ticks. */
   checks?: { copied: number[]; encoded: number[] };
}
export interface CutIntent {
   audioTracks?: number[];
   extension?: string;
   combined?: boolean;
   excludedStreams?: number[];
   /** Never encode anything. Cuts widen to the nearest points that copy cleanly. */
   lossless?: boolean;
   /** The part of the picture to keep. Encodes every frame, or with `lossless` only narrows the window in the stream's headers. */
   crop?: Crop | undefined;
}
export function keepsStream(stream: Pick<MediaStream, "index" | "type">, intent: Pick<CutIntent, "audioTracks" | "excludedStreams">): boolean {
   if (intent.excludedStreams?.includes(stream.index)) return false;
   return stream.type !== "audio" || intent.audioTracks === undefined || intent.audioTracks.includes(stream.index);
}
/** Their encoders count frames, so a source with irregular frame timing cannot be matched. */
const countsFrames = new Set(["mpeg4", "mpeg2video", "mpeg1video", "wmv1", "wmv2"]);
const isSteady = (times: ArrayLike<number>) => {
   for (let index = 2; index < times.length; index++) if (Math.abs(times[index]! - times[index - 1]! - (times[1]! - times[0]!)) > 1) return false;
   return true;
};
/**
 * Display times where a copy can stop: every frame shown before the point is also decoded
 * before every frame shown after it, so nothing kept depends on a dropped frame. These fall
 * after each reference frame, a few frames apart, and on every frame without reordering.
 */
export function cleanEnds(packets: readonly Pick<PacketPoint, "pts" | "dts" | "key">[]): number[] {
   const sorted = [...packets].sort((a, b) => a.pts - b.pts);
   const laterDts = new Array<number>(sorted.length + 1).fill(Number.POSITIVE_INFINITY);
   for (let index = sorted.length - 1; index >= 0; index--) laterDts[index] = Math.min(laterDts[index + 1]!, sorted[index]!.dts);
   const ends: number[] = [];
   let earlierDts = Number.NEGATIVE_INFINITY;
   // A window opens on a keyframe with its leading pictures, so frames shown before it and left out decode before it.
   const opens = sorted.some((packet) => packet.key && packet.dts === laterDts[0]);
   for (const [index, packet] of sorted.entries()) {
      const opening = index === 0 && opens;
      if ((index > 0 || opening) && earlierDts < laterDts[index]!) ends.push(packet.pts);
      earlierDts = Math.max(earlierDts, packet.dts);
   }
   return ends;
}

/** Codecs whose headers can show a part of the coded picture, so a crop leaves the frames as they are. */
const headerCropCodecs = new Set(["h264", "hevc"]);

/** Why the video cannot be cropped this way, or null. */
function cropProblem(video: MediaStream, crop: Crop, lossless: boolean): string | null {
   const codec = video.codec.toUpperCase();
   if (!sameCrop(fitCrop(video, crop), crop)) return "The crop does not fit this video. Crop it again.";
   const headers = headerCropCodecs.has(video.codec);
   if (lossless) return headers ? null : `${codec} video can't be cropped without re-encoding. Turn off Force lossless export or remove the crop.`;
   const otherwise = headers ? " Turn on Force lossless export to crop it." : "";
   if (!cropEncoderConfig(video)) return `AttaCut can't crop this ${codec} video yet.${otherwise}`;
   if (video.dynamicHdr) return `This file uses dynamic HDR metadata, which re-encoding the crop would change.${otherwise}`;
   if (video.codec !== "hevc" && (video.masterDisplay || video.maxCll)) return `Cropping would lose this video's HDR brightness information.${otherwise}`;
   if (video.fieldOrder && !["unknown", "progressive"].includes(video.fieldOrder) && !supportsInterlacedEncoding(video.codec))
      return "AttaCut can't crop this interlaced video yet.";
   return null;
}

export async function analyzeCut(source: ProbedSource, clip: Clip, signal?: AbortSignal, intent: CutIntent = {}): Promise<CutAnalysis> {
   const analysis = await analyzeRange(source, clip, signal, intent);
   const extension = (intent.extension ?? source.exportExtension).toLowerCase();
   const changes = [...(analysis.changes ?? [])];
   const streams = source.streams.map((stream): StreamAssessment => {
      const result = (action: StreamAssessment["action"], reason: string): StreamAssessment => ({ index: stream.index, type: stream.type, action, reason });
      if (stream.type === "audio" && intent.audioTracks && !intent.audioTracks.includes(stream.index))
         return result("omit", "Excluded by your audio selection");
      if (intent.excludedStreams?.includes(stream.index)) return result("omit", "Turned off in the export options");
      if (analysis.method === "unsupported") return result("unsupported", analysis.message);
      if (analysis.execution === "file-copy") return result("copy", "Original file copied unchanged");
      if (stream.chapterTrack) return result("convert", "Chapters are written again for the output");
      if (stream.type === "data" && !containerKeepsData(extension)) return result("omit", "The output container cannot hold telemetry");
      if (stream.type === "subtitle" && textSubtitleCodecs.has(stream.codec) && subtitleCodecFor(extension, stream.codec) !== stream.codec) {
         const codec = subtitleCodecFor(extension, stream.codec);
         changes.push("Subtitles change format. Some styling may not survive.");
         return result("convert", `${analysis.execution === "remux" ? "Convert" : "Trim captions and convert"} ${stream.codec} to ${codec}`);
      }
      if (intent.crop && stream.index === source.primaryVideoIndex && analysis.encodedSeconds) return result("encode", "Encode the cropped picture");
      if (analysis.execution === "remux" || stream.attachedPicture || stream.type === "attachment") return result("copy", "Original stream retained");
      if (stream.type === "video")
         return result(
            analysis.encodedSeconds ? "encode" : "trim",
            analysis.encodedSeconds
               ? analysis.spans.every((span) => span.encode)
                  ? "Encode selected frames for accurate cuts"
                  : "Encode cut boundaries and copy the remaining frames"
               : "Copy selected frames"
         );
      if (stream.type === "audio")
         return isLosslessAudio(stream.codec) && !intent.lossless
            ? result("encode", "Trim and encode without audio quality loss")
            : result("trim", "Copy selected audio packets");
      if (stream.type === "subtitle" && textSubtitleCodecs.has(stream.codec)) return result("trim", "Trim caption timing to the selected range");
      return result("trim", "Retain content within the selected range");
   });
   return { ...analysis, streams, changes: [...new Set(changes)] };
}

async function analyzeRange(source: ProbedSource, clip: Clip, signal?: AbortSignal, intent: CutIntent = {}): Promise<CutAnalysis> {
   const end = sourceEnd(source);
   const seconds = (ticks: number) => secondsAt(source.clock, ticks);
   const unsupported = (message: string): CutAnalysis => ({
      execution: "trim",
      clip,
      range: { start: 0, end: 0 },
      spans: [],
      method: "unsupported",
      encodedSeconds: 0,
      message,
   });
   if (clip.start < 0 || clip.end > source.duration + 0.0001 || clip.end <= clip.start) return unsupported("The selected range is outside the video.");
   const destination = (intent.extension ?? source.exportExtension).toLowerCase();
   const keepsData = containerKeepsData(destination);
   const kept = source.streams.filter((stream) => keepsStream(stream, intent));
   // A source's own container holds its streams. Another container is checked stream by
   // stream, so nothing is dropped inside the muxer without the user seeing why.
   if (destination !== source.extension.toLowerCase())
      for (const stream of kept) {
         const reason = containerRejects(destination, stream);
         if (reason) return unsupported(reason);
      }
   if (
      intent.lossless &&
      kept.some((stream) => stream.type === "subtitle" && textSubtitleCodecs.has(stream.codec) && subtitleCodecFor(destination, stream.codec) !== stream.codec)
   )
      return unsupported(
         "This format would have to convert the subtitles, so the export would not be lossless. Turn off the subtitles in Advanced or pick another format."
      );
   const dataNote =
      kept.some((stream) => stream.type === "data" && !stream.chapterTrack) && !keepsData
         ? " This output container cannot store telemetry tracks, so they are left out."
         : "";
   const { frames } = await frameIndex(source, signal);
   if (!frames.length) return unsupported("This file has no usable frame timestamps.");
   const { crop } = intent;
   const video = primaryVideo(source);
   if (crop) {
      const problem = video ? cropProblem(video, crop, !!intent.lossless) : "No video track.";
      if (problem) return unsupported(problem);
   }
   if (crop && !intent.lossless && countsFrames.has(video!.codec) && !isSteady(frames))
      return unsupported(`AttaCut can't crop this ${video!.codec.toUpperCase()} video because its frame timing varies.`);
   /** Frames across a cropped cut to compare with the source. Cropping changes all of them, not just those near the cuts. */
   const samples = (from: number, to: number) => {
      const first = lowerBound(frames, from);
      const last = lowerBound(frames, to) - 1;
      return [...new Set([0, 1, 2, 3, 4].map((part) => frames[first + Math.floor(((last - first) * part) / 4)]!))];
   };
   if (crop && clip.start === 0 && Math.abs(clip.end - source.duration) < 0.0001) {
      const encode = !intent.lossless;
      const decodeFrom = encode ? (await packetWindow(source, frames[0]!, frames[0]!, signal)).findLast((packet) => packet.key)?.pts : undefined;
      return {
         execution: "remux",
         clip,
         range: { start: 0, end },
         spans: [encode ? { start: 0, end: end + 1, encode, decodeFrom: decodeFrom ?? frames[0]! } : { start: -(2 ** 50), end: end + 1, encode }],
         method: encode ? "crop" : "copy",
         encodedSeconds: encode ? source.duration : 0,
         frameCount: frames.length,
         message: (encode ? "Cropped and re-encoded" : "Original streams copied") + dataNote,
         changes: dataNote ? [dataNote.trim()] : [],
         checks: encode ? { copied: [], encoded: samples(0, end + 1) } : { copied: samples(0, end + 1), encoded: [] },
      };
   }
   if (clip.start === 0 && Math.abs(clip.end - source.duration) < 0.0001) {
      const identical = !intent.combined && (intent.extension ?? source.extension).toLowerCase() === source.extension.toLowerCase();
      const fullCopy = identical && kept.length === source.streams.length;
      return {
         execution: fullCopy ? "file-copy" : "remux",
         clip,
         range: { start: 0, end },
         spans: [{ start: -(2 ** 50), end: end + 1, encode: false }],
         method: "copy",
         encodedSeconds: 0,
         frameCount: frames.length,
         message: fullCopy || !dataNote ? "Original streams copied" : `Original streams copied.${dataNote}`,
         changes: fullCopy || !dataNote ? [] : [dataNote.trim()],
      };
   }
   if (!video) return unsupported("No video track.");
   if (source.streams.some((stream) => !["audio", "video", "subtitle", "attachment", "data"].includes(stream.type)))
      return unsupported("This file contains stream types that cannot yet be preserved during trimming.");
   if (kept.some((stream) => stream.type === "subtitle" && !textSubtitleCodecs.has(stream.codec) && containerFamily(destination) !== ".mkv"))
      return unsupported("This file contains bitmap subtitles that cannot be stored in this output container yet.");
   if (kept.some((stream) => stream.attachedPicture) && intent.combined)
      return unsupported(
         "Trimming files with embedded cover pictures into one combined video is not supported yet. Turn off the cover in Advanced to continue."
      );
   if (source.streams.filter((stream) => stream.type === "video" && !stream.attachedPicture).length !== 1)
      return unsupported("Cutting files with multiple video tracks is not supported yet.");
   let start = await frameAt(source, clip.start, signal);
   let stop = await frameAt(source, clip.end, signal);
   if (stop <= start) return unsupported("This selection is shorter than one video frame.");
   const [startPackets, endPackets] = await Promise.all([packetWindow(source, start, start, signal), packetWindow(source, stop, stop, signal)]);
   if (!startPackets.length || !endPackets.length) return unsupported("This file has no usable frame timestamps near the selected cuts.");
   const allIntra = isIntraCodec(video.codec) || [...startPackets, ...endPackets].every((packet) => packet.key);
   if (intent.lossless && !allIntra) {
      // Force lossless is a safety net, so it keeps every selected frame: the start widens to
      // the keyframe before it and the end to the next point the copy can stop cleanly.
      // A keyframe an MP4 edit list hides before the first frame can be decoded from but not copied.
      const shown = (await frameIndex(source, signal)).frames[0] ?? Number.NEGATIVE_INFINITY;
      const keys = startPackets
         .filter((packet) => packet.key && packet.pts >= shown)
         .map((packet) => packet.pts)
         .sort((a, b) => a - b);
      const widened = keys.filter((time) => time <= start).at(-1) ?? keys.find((time) => time > start);
      const closing = [...cleanEnds(endPackets), end].sort((a, b) => a - b).find((time) => time >= stop) ?? end;
      if (widened === undefined || closing <= widened)
         return unsupported("No keyframe falls inside this clip, so it cannot be cut without re-encoding. Make it longer or turn off Force lossless export.");
      start = widened;
      stop = closing;
   }
   const keyBefore = (packets: PacketPoint[], time: number) => packets.filter((packet) => packet.key && packet.pts <= time).at(-1);
   const nextKey = startPackets.find((packet) => packet.key && packet.pts >= start)?.pts;
   const copyStart = nextKey ?? stop;
   // Copying up to the last clean point leaves only the few frames reordered across the cut to encode.
   const copyEnd = stop >= end ? stop : (cleanEnds(endPackets).findLast((time) => time <= stop) ?? start);
   const points = [...new Map([...startPackets, ...endPackets].map((packet) => [packet.pts, packet])).values()].sort((a, b) => a.pts - b.pts);
   const decodeFrom = (time: number) => keyBefore(points, time)?.pts ?? points[0]!.pts;
   const spans: Span[] = [];
   if (crop && !intent.lossless) spans.push({ start, end: stop, encode: true, decodeFrom: decodeFrom(start) });
   else if (allIntra || intent.lossless) spans.push({ start, end: stop, encode: false });
   else if (copyEnd <= copyStart) spans.push({ start, end: stop, encode: true, decodeFrom: decodeFrom(start) });
   else {
      if (copyStart > start) spans.push({ start, end: copyStart, encode: true, decodeFrom: decodeFrom(start) });
      spans.push({ start: copyStart, end: copyEnd, encode: false });
      if (copyEnd < stop) spans.push({ start: copyEnd, end: stop, encode: true, decodeFrom: decodeFrom(copyEnd) });
   }
   const inSpan = (span: Span) => points.filter((point) => point.pts >= span.start && point.pts < span.end).map((point) => point.pts);
   const copied = [
      ...new Set(
         spans
            .filter((span) => !span.encode)
            .flatMap((span) => {
               const times = inSpan(span);
               return [...times.slice(0, 2), ...times.slice(-2)];
            })
      ),
   ];
   const encoding = !!crop && !intent.lossless;
   const encoded = [
      ...new Set(
         encoding
            ? samples(start, stop)
            : spans
                 .filter((span) => span.encode)
                 .flatMap((span) => {
                    const times = inSpan(span);
                    return times.length ? [times[0]!, times.at(-1)!] : [];
                 })
      ),
   ];
   const encodedTicks = spans.filter((span) => span.encode).reduce((sum, span) => sum + span.end - span.start, 0);
   const encodedSeconds = seconds(encodedTicks);
   if (encodedTicks && !encoding && !encoderConfig(video))
      return unsupported(`AttaCut cannot re-encode ${video.codec.toUpperCase()} video at the cuts yet. Turn on Force lossless export or Snap to keyframes.`);
   if (encodedTicks && !encoding && countsFrames.has(video.codec)) {
      const intervals = [startPackets, endPackets].flatMap((packets) => packets.slice(1).map((point, index) => point.pts - packets[index]!.pts));
      if (intervals.some((interval) => Math.abs(interval - intervals[0]!) > 1))
         return unsupported(
            `AttaCut cannot re-encode the cuts of this ${video.codec.toUpperCase()} video because its frame timing varies. Turn on Force lossless export or Snap to keyframes.`
         );
   }
   if (encodedTicks && !encoding && video.dynamicHdr)
      return unsupported("This file uses dynamic HDR metadata. Re-encoding the cuts would change it. Turn on Force lossless export or Snap to keyframes.");
   if (encodedTicks && !encoding && video.codec !== "hevc" && (video.masterDisplay || video.maxCll))
      return unsupported("Re-encoding the cuts would lose this video's HDR brightness information. Turn on Force lossless export or Snap to keyframes.");
   if (encodedTicks && !encoding && video.fieldOrder && !["unknown", "progressive"].includes(video.fieldOrder) && !supportsInterlacedEncoding(video.codec))
      return unsupported("AttaCut cannot re-encode the cuts of interlaced video yet. Turn on Force lossless export or Snap to keyframes.");
   const frameDuration = Math.max(
      0,
      ...[startPackets, endPackets].flatMap((packets) =>
         packets.map((point, index) => Math.max(point.duration, (packets[index + 1]?.pts ?? point.pts) - point.pts))
      )
   );
   return {
      execution: "trim",
      clip: { ...clip, start: seconds(start), end: seconds(stop) },
      range: { start, end: stop },
      spans,
      method: encoding ? "crop" : encodedTicks ? "boundary" : "copy",
      changes: dataNote ? [dataNote.trim()] : [],
      encodedSeconds,
      message:
         (encoding
            ? "Cropped and re-encoded"
            : encodedTicks
              ? `${encodedSeconds.toFixed(2)}s near the cuts re-encoded; remaining video copied`
              : "Original streams copied") + dataNote,
      frameCount: lowerBound(frames, stop) - lowerBound(frames, start),
      ...(frameDuration > 0 ? { frameDuration } : {}),
      checks: { copied, encoded },
   };
}

export interface CutOptions {
   signal?: AbortSignal;
   onProgress?: (fraction: number) => void;
   audioTracks?: number[];
   excludedStreams?: number[];
   lossless?: boolean;
   crop?: Crop | undefined;
   chapters?: ChapterMark[];
   overwrite?: boolean;
   replaceSource?: boolean;
   onStage?: (stage: ExportStage) => void;
}

/** Source chapters inside the clips, moved onto the output's clock. */
function clipChapters(source: ProbedSource, cuts: CutAnalysis[]): ChapterMark[] {
   let offset = 0;
   return cuts.flatMap((cut) => {
      const { start, end } = cut.clip;
      const result = source.chapters
         .filter((chapter) => chapter.end > start && chapter.start < end)
         .map((chapter) => ({
            start: offset + Math.max(chapter.start, start) - start,
            end: offset + Math.min(chapter.end, end) - start,
            title: chapter.title,
            ...(chapter.tags ? { tags: chapter.tags } : {}),
         }));
      offset += end - start;
      return result;
   });
}

/** The engine's export job: one pass that copies or encodes every clip into a single output. */
function exportJob(source: ProbedSource, cuts: CutAnalysis[], output: string, extension: string, options: CutOptions): Record<string, unknown> {
   const video = primaryVideo(source)!;
   const kept = (stream: MediaStream) => keepsStream(stream, options) && !stream.chapterTrack;
   const of = (type: string) => source.streams.filter((stream) => stream.type === type && kept(stream));
   const whole = cuts.length === 1 && cuts[0]!.execution !== "trim";
   const { crop } = options;
   const converting = whole && !crop ? extension !== source.extension.toLowerCase() : true;
   const flags = isMp4Container(extension) ? movFlags(source.formatTags, converting) : "";
   const origin = source.clock.origin;
   const tag = videoTag(video, extension, converting);
   return {
      path: readPath(source),
      output,
      video: video.index,
      videos: of("video")
         .filter((stream) => stream.index !== video.index && !stream.attachedPicture)
         .map((stream) => stream.index),
      ...(crop ? { crop } : {}),
      videoOptions: { encoder: crop ? cropEncoderConfig(video) : encoderConfig(video), ...(tag ? { tag } : {}) },
      audio: of("audio").map((stream) => ({ index: stream.index, encode: isLosslessAudio(stream.codec) && !options.lossless && !whole })),
      subtitles: of("subtitle").map((stream) => ({
         index: stream.index,
         bitmap: !textSubtitleCodecs.has(stream.codec),
         codec: textSubtitleCodecs.has(stream.codec) ? subtitleCodecFor(extension, stream.codec) : stream.codec,
      })),
      data: containerKeepsData(extension) ? of("data").map((stream) => stream.index) : [],
      covers: source.streams.filter((stream) => stream.attachedPicture && kept(stream)).map((stream) => stream.index),
      attachments: of("attachment").map((stream) => stream.index),
      chapters: options.chapters ?? (whole ? source.chapters : clipChapters(source, cuts)),
      ...(flags ? { muxerOptions: { movflags: flags } } : {}),
      clips: cuts.map((cut) => ({
         start: cut.range.start + origin,
         end: cut.range.end + origin,
         spans: cut.spans.map((span) => ({
            start: span.start + origin,
            end: span.end + origin,
            encode: span.encode,
            ...(span.decodeFrom === undefined ? {} : { decodeFrom: span.decodeFrom + origin }),
         })),
      })),
   };
}

/** Exports one clip, or several joined into one file, then checks the result before it is published. */
export async function exportCuts(source: ProbedSource, cuts: CutAnalysis[], destination: string, options: CutOptions = {}): Promise<void> {
   const unsupported = cuts.find((cut) => cut.method === "unsupported");
   if (unsupported) throw new Error(unsupported.message);
   destination = resolve(destination);
   await assertSourceUnchanged(source);
   const extension = extname(destination).toLowerCase();
   const unchanged = source.streams.every((stream) => keepsStream(stream, options));
   const copiedFile = cuts.length === 1 && cuts[0]!.execution === "file-copy" && unchanged && extension === source.extension.toLowerCase();
   // Exports run on their own engine at background priority, so the editor stays responsive.
   const core = new MediaCore({ lowPriority: true });
   try {
      await withTemporaryOutput(dirname(destination), ".attacut-", async (temporary) => {
         const output = join(temporary, `output${extension}`);
         options.onStage?.(cuts.some((cut) => cut.method !== "copy") ? "encoding" : "copying");
         if (copiedFile)
            await copyLargeFile(readPath(source), output, { signal: options.signal, onProgress: (fraction) => options.onProgress?.(0.9 * fraction) });
         else
            await core.call("export", exportJob(source, cuts, output, extension, options), {
               signal: options.signal,
               onProgress: (fraction) => options.onProgress?.(0.9 * fraction),
            });
         options.signal?.throwIfAborted();
         options.onStage?.("checking");
         options.onProgress?.(0.92);
         if (!copiedFile) await verifyCut(core, source, cuts, output, options);
         await assertSourceUnchanged(source);
         options.onStage?.("saving");
         options.onProgress?.(0.98);
         await publishOutput(output, destination, options.overwrite, source.path, options.replaceSource, exportPublishOptions(source));
         options.onProgress?.(1);
      });
   } finally {
      core.stop();
   }
}
