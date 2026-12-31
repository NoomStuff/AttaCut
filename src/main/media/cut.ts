import { dirname, extname, join, resolve } from "node:path";
import type { Clip, ExportPlanItem, StreamAssessment, ExportStage, MediaStream } from "../../shared/types.ts";
import { primaryVideo, secondsAt } from "../../shared/types.ts";
import { containerFamily, containerRejects, subtitleCodecFor } from "../../shared/export-format.ts";
import { lowerBound } from "../../shared/sorted";
import { copyLargeFile } from "../files.ts";
import { withTemporaryOutput } from "./transaction";
import { exportPublishOptions, publishOutput } from "./publish.ts";
import type { BackupOptions } from "./trash.ts";
import type { ProbedSource, PacketPoint } from "./probe.ts";
import { assertSourceUnchanged, frameAt, frameIndex, framesEnd, packetWindow, readPath } from "./probe.ts";
import { MediaCore, mediaCore } from "./core.ts";
import { verifyCut } from "./verify.ts";
import { encoderConfig, isIntraCodec, containerKeepsData, isMp4Container, movFlags, storedLanguage, supportsInterlacedEncoding, videoTag } from "./formats.ts";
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
}
export function keepsStream(stream: Pick<MediaStream, "index" | "type">, intent: Pick<CutIntent, "audioTracks" | "excludedStreams">): boolean {
   if (intent.excludedStreams?.includes(stream.index)) return false;
   return stream.type !== "audio" || intent.audioTracks === undefined || intent.audioTracks.includes(stream.index);
}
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

/** Whether an MP4 edit list hides frames the first or last ones may need, as phones do when they trim. Only a copy of the file can keep those. */
async function hidesFrames(source: ProbedSource, frames: Float64Array, signal?: AbortSignal): Promise<boolean> {
   const first = frames[0]!;
   const last = frames[frames.length - 1]!;
   const [opening, closing] = await Promise.all([packetWindow(source, first, first, signal), packetWindow(source, last, last, signal)]);
   return (opening.length > 0 && !opening.some((packet) => packet.key && packet.pts === first)) || closing.some((packet) => packet.pts > last);
}

async function analyzeRange(source: ProbedSource, clip: Clip, signal?: AbortSignal, intent: CutIntent = {}): Promise<CutAnalysis> {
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
   const end = framesEnd(source, frames);
   if (clip.start === 0 && Math.abs(clip.end - source.duration) < 0.0001 && source.statedDuration === undefined) {
      const identical = !intent.combined && (intent.extension ?? source.extension).toLowerCase() === source.extension.toLowerCase();
      const fullCopy = identical && kept.length === source.streams.length;
      if (fullCopy || !(await hidesFrames(source, frames, signal)))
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
   const video = primaryVideo(source);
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
   if (source.extension.toLowerCase() === ".avi" && ["h264", "hevc"].includes(video.codec) && video.videoDelay)
      return unsupported("This AVI file does not store the order its frames are shown in, so it cannot be cut accurately.");
   let start = await frameAt(source, clip.start, signal);
   let stop = await frameAt(source, clip.end, signal);
   if (stop <= start) return unsupported("This selection is shorter than one video frame.");
   const [startPackets, endPackets] = await Promise.all([packetWindow(source, start, start, signal), packetWindow(source, stop, stop, signal)]);
   if (!startPackets.length || !endPackets.length) return unsupported("This file has no usable frame timestamps near the selected cuts.");
   // Frames hidden after the last one are not part of any cut, also when the sound runs on past them.
   const lastFrame = frames[frames.length - 1]!;
   const hidden = endPackets.find((packet) => packet.pts > lastFrame)?.pts ?? Infinity;
   const cleaned = cleanEnds(endPackets);
   const ends = cleaned.filter((time) => time <= hidden);
   // The end of the file is clean as well, unless the last frames need hidden ones.
   if (hidden === Infinity || cleaned.includes(hidden)) ends.push(end);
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
      const closing = ends.filter((time) => time >= stop && time <= end);
      if (widened === undefined || widened >= stop)
         return unsupported("No keyframe falls inside this clip, so it cannot be cut without re-encoding. Make it longer or turn off Force lossless export.");
      if (!closing.length)
         return unsupported(
            "The last frames of this video need ones that were trimmed off after them, so they cannot be cut without re-encoding. End the clip a few frames earlier or turn off Force lossless export."
         );
      start = widened;
      stop = Math.min(...closing);
   }
   const keyBefore = (packets: PacketPoint[], time: number) => packets.filter((packet) => packet.key && packet.pts <= time).at(-1);
   const nextKey = startPackets.find((packet) => packet.key && packet.pts >= start)?.pts;
   const copyStart = nextKey ?? stop;
   // Copying up to the last clean point leaves only the few frames reordered across the cut to encode.
   const copyEnd = Math.max(...ends.filter((time) => time <= stop));
   // FFmpeg drops the encoded frame right after an open HEVC keyframe, so a keyframe copied alone is encoded with the rest.
   const lonely = video.codec === "hevc" && copyEnd < stop && lowerBound(frames, copyEnd) - lowerBound(frames, copyStart) === 1;
   const points = [...new Map([...startPackets, ...endPackets].map((packet) => [packet.pts, packet])).values()].sort((a, b) => a.pts - b.pts);
   const decodeFrom = (time: number) => keyBefore(points, time)?.pts ?? points[0]!.pts;
   const spans: Span[] = [];
   if (allIntra || intent.lossless) spans.push({ start, end: stop, encode: false });
   else if (copyEnd <= copyStart || lonely) spans.push({ start, end: stop, encode: true, decodeFrom: decodeFrom(start) });
   else {
      if (copyStart > start) spans.push({ start, end: copyStart, encode: true, decodeFrom: decodeFrom(start) });
      spans.push({ start: copyStart, end: copyEnd, encode: false });
      if (copyEnd < stop) spans.push({ start: copyEnd, end: stop, encode: true, decodeFrom: decodeFrom(copyEnd) });
   }
   const inSpan = (span: Span) => points.filter((point) => point.pts >= span.start && point.pts < span.end && point.pts <= lastFrame).map((point) => point.pts);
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
   const encoded = [
      ...new Set(
         spans
            .filter((span) => span.encode)
            .flatMap((span) => {
               const times = inSpan(span);
               return times.length ? [times[0]!, times.at(-1)!] : [];
            })
      ),
   ];
   const encodedTicks = spans.filter((span) => span.encode).reduce((sum, span) => sum + span.end - span.start, 0);
   const encodedSeconds = seconds(encodedTicks);
   if (encodedTicks && !encoderConfig(video))
      return unsupported(`AttaCut cannot re-encode ${video.codec.toUpperCase()} video at the cuts yet. Turn on Force lossless export or Snap to keyframes.`);
   if (encodedTicks && ["mpeg4", "mpeg2video", "mpeg1video", "wmv1", "wmv2"].includes(video.codec)) {
      // These encoders count frames, so a source with irregular frame timing cannot be matched.
      const intervals = [startPackets, endPackets].flatMap((packets) => packets.slice(1).map((point, index) => point.pts - packets[index]!.pts));
      if (intervals.some((interval) => Math.abs(interval - intervals[0]!) > 1))
         return unsupported(
            `AttaCut cannot re-encode the cuts of this ${video.codec.toUpperCase()} video because its frame timing varies. Turn on Force lossless export or Snap to keyframes.`
         );
   }
   if (encodedTicks && video.dynamicHdr)
      return unsupported("This file uses dynamic HDR metadata. Re-encoding the cuts would change it. Turn on Force lossless export or Snap to keyframes.");
   if (encodedTicks && video.codec !== "hevc" && (video.masterDisplay || video.maxCll))
      return unsupported("Re-encoding the cuts would lose this video's HDR brightness information. Turn on Force lossless export or Snap to keyframes.");
   if (encodedTicks && video.fieldOrder && !["unknown", "progressive"].includes(video.fieldOrder) && !supportsInterlacedEncoding(video.codec))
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
      method: encodedTicks ? "boundary" : "copy",
      changes: dataNote ? [dataNote.trim()] : [],
      encodedSeconds,
      message: (encodedTicks ? `${encodedSeconds.toFixed(2)}s near the cuts re-encoded; remaining video copied` : "Original streams copied") + dataNote,
      frameCount: lowerBound(frames, stop) - lowerBound(frames, start),
      ...(frameDuration > 0 ? { frameDuration } : {}),
      checks: { copied, encoded },
   };
}

export interface CutOptions extends PublishTarget {
   signal?: AbortSignal;
   audioTracks?: number[];
   excludedStreams?: number[];
   lossless?: boolean;
   chapters?: ChapterMark[];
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
   const converting = whole ? extension !== source.extension.toLowerCase() : true;
   const flags = isMp4Container(extension) ? movFlags(source.formatTags, source.extension, converting) : "";
   const origin = source.clock.origin;
   const tag = videoTag(video, extension, converting);
   return {
      path: readPath(source),
      output,
      video: video.index,
      videos: of("video")
         .filter((stream) => stream.index !== video.index && !stream.attachedPicture)
         .map((stream) => stream.index),
      videoOptions: { encoder: encoderConfig(video), ...(tag ? { tag } : {}) },
      audio: of("audio").map((stream) => ({ index: stream.index, encode: isLosslessAudio(stream.codec) && !options.lossless && !whole })),
      subtitles: of("subtitle").map((stream) => ({
         index: stream.index,
         bitmap: !textSubtitleCodecs.has(stream.codec),
         codec: textSubtitleCodecs.has(stream.codec) ? subtitleCodecFor(extension, stream.codec) : stream.codec,
      })),
      languages: Object.fromEntries(
         source.streams.map((stream) => [stream.index, storedLanguage(stream.language, extension)]).filter(([, language]) => language)
      ),
      data: containerKeepsData(extension) ? of("data").map((stream) => stream.index) : [],
      covers: source.streams.filter((stream) => stream.attachedPicture && kept(stream)).map((stream) => stream.index),
      attachments: of("attachment").map((stream) => stream.index),
      frames: cuts.reduce((sum, cut) => sum + (cut.frameCount ?? 0), 0),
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

/**
 * Makes one clip, or several joined into one file, in a work folder inside `directory`. `finish` receives the
 * checked output and publishes it. Whatever is left in the work folder afterwards is deleted.
 */
export async function makeCuts(
   source: ProbedSource,
   cuts: CutAnalysis[],
   { directory, extension, hidden }: { directory: string; extension: string; hidden?: boolean },
   options: CutOptions,
   finish: (output: string) => Promise<void>
): Promise<void> {
   const unsupported = cuts.find((cut) => cut.method === "unsupported");
   if (unsupported) throw new Error(unsupported.message);
   await assertSourceUnchanged(source);
   const unchanged = source.streams.every((stream) => keepsStream(stream, options));
   const copiedFile = cuts.length === 1 && cuts[0]!.execution === "file-copy" && unchanged && extension === source.extension.toLowerCase();
   await withTemporaryOutput(directory, ".attacut-", async (temporary) => {
      if (hidden) await mediaCore.call("hide", { path: temporary }, { signal: options.signal });
      const output = join(temporary, `output${extension}`);
      // Exports run on their own engine at background priority, so the editor stays responsive.
      const core = new MediaCore({ lowPriority: true });
      try {
         options.onStage?.(cuts.some((cut) => cut.method === "boundary") ? "encoding" : "copying");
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
      } finally {
         core.stop();
      }
      await finish(output);
   });
}

export interface PublishTarget extends BackupOptions {
   overwrite?: boolean;
   replaceSource?: boolean;
   onStage?: (stage: ExportStage) => void;
   onProgress?: (fraction: number) => void;
}
/** Puts a checked output in its place. */
export async function publishCuts(source: ProbedSource, output: string, destination: string, options: PublishTarget): Promise<void> {
   await assertSourceUnchanged(source);
   options.onStage?.("saving");
   options.onProgress?.(0.98);
   await publishOutput(output, destination, options.overwrite, source.path, options.replaceSource, {
      ...exportPublishOptions(source),
      signal: options.signal,
      onBackup: (fraction) => {
         options.onStage?.("backup");
         options.onBackup?.(fraction);
      },
   });
   options.onProgress?.(1);
}

export async function exportCuts(source: ProbedSource, cuts: CutAnalysis[], destination: string, options: CutOptions = {}): Promise<void> {
   destination = resolve(destination);
   const target = { directory: dirname(destination), extension: extname(destination).toLowerCase() };
   await makeCuts(source, cuts, target, options, (output) => publishCuts(source, output, destination, options));
}
