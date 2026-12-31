import { extname } from "node:path";
import { audioStreams, primaryVideo, secondsAt } from "../../shared/types";
import type { MediaStream } from "../../shared/types";
import type { ProbedSource } from "./probe.ts";
import { doubles, frameIndex, framesEnd, probeFile, readPath } from "./probe.ts";
import type { MediaCore } from "./core.ts";
import type { CutAnalysis, CutOptions } from "./cut.ts";
import { keepsStream } from "./cut.ts";
import { lowerBound } from "../../shared/sorted";
import { isLosslessAudio } from "./mux";
import { containerKeepsData, storedLanguage } from "./formats.ts";

function ratio(value: string): number {
   const [a, b] = value.split("/").map(Number);
   return a && b ? a / b : 0;
}
/** MP4 stores one name for MP2 and MP3, so an unchanged MP2 track reads back as MP3. */
const isMpegAudio = (codec: string) => codec === "mp2" || codec === "mp3";
function audioPacketDuration(stream: MediaStream, copied = false): number {
   // Copied lossless packets end on their own block boundaries, up to about a tenth of a second.
   if (isLosslessAudio(stream.codec)) return copied ? 0.1 : 1 / (stream.sampleRate || 48000);
   const samples =
      stream.codec === "aac" ? 1024 : isMpegAudio(stream.codec) ? 1152 : ["ac3", "eac3"].includes(stream.codec) ? 1536 : stream.codec === "opus" ? 960 : 2048;
   return samples / (stream.sampleRate || 48000);
}

/** Every check an export must pass before it replaces anything at its destination. */
export async function verifyCut(core: MediaCore, source: ProbedSource, cuts: CutAnalysis[], output: string, options: CutOptions): Promise<void> {
   const signal = options.signal;
   const actual = await probeFile(output, signal, core);
   await verifyStructure(core, source, cuts, actual, options);
   options.onProgress?.(0.94);
   await verifyFrames(core, source, cuts, actual, options);
   options.onProgress?.(0.96);
   if (options.lossless) await verifyLosslessPackets(core, source, actual, cuts, options.audioTracks, signal);
}

async function verifyStructure(core: MediaCore, source: ProbedSource, cuts: CutAnalysis[], actual: ProbedSource, options: CutOptions): Promise<void> {
   const signal = options.signal;
   const extension = extname(actual.path).toLowerCase();
   const ignored = containerKeepsData(extension) ? [] : ["data"];
   const copiedAudio = !!options.lossless;
   const duration = cuts.reduce((sum, cut) => sum + cut.clip.end - cut.clip.start, 0);
   const expected = source.streams.filter((stream) => keepsStream(stream, options) && !ignored.includes(stream.type) && !stream.chapterTrack);
   // A timecode kept as a tag becomes a track in MP4-family outputs.
   const addsTimecode = !source.streams.some((stream) => stream.timecodeTrack);
   const quiet = quietTracks(core, source, cuts, signal);
   for (const type of new Set([...expected, ...actual.streams].map((stream) => stream.type))) {
      const wanted = expected.filter((stream) => stream.type === type);
      const after = actual.streams.filter((stream) => stream.type === type && !stream.chapterTrack && !(addsTimecode && stream.timecodeTrack));
      const before = type === "audio" ? await storedTracks(wanted, after.length, quiet) : wanted;
      if (before.length !== after.length) throw new Error(`The export did not preserve the expected ${type} tracks. No output was published.`);
      for (const [index, stream] of before.entries()) {
         const result = after[index]!;
         if (type === "attachment" && source.attachmentHashes[stream.index] !== actual.attachmentHashes[result.index])
            throw new Error("The export changed an attachment. No output was published.");
         if (stream.attachedPicture) {
            const [original, copy] = await Promise.all([
               packetHashes(core, readPath(source), [stream.index], null, signal),
               packetHashes(core, actual.path, [result.index], null, signal),
            ]);
            if (!result.attachedPicture || !original[0]?.[0] || original[0][0] !== copy[0]?.[0])
               throw new Error("The export changed a cover image. No output was published.");
         }
         if ((type === "video" || type === "audio") && stream.codec !== result.codec && !(isMpegAudio(stream.codec) && isMpegAudio(result.codec)))
            throw new Error(`The export changed a ${type} codec. No output was published.`);
         if (
            type === "video" &&
            (stream.width !== result.width ||
               stream.height !== result.height ||
               stream.pixelFormat !== result.pixelFormat ||
               stream.rotation !== result.rotation)
         )
            throw new Error("The export changed the video format. No output was published.");
         if (
            type === "video" &&
            stream.sampleAspectRatio &&
            !["N/A", "0:1"].includes(stream.sampleAspectRatio) &&
            stream.sampleAspectRatio !== result.sampleAspectRatio
         )
            throw new Error("The export changed video pixel proportions. No output was published.");
         if (
            type === "audio" &&
            ((stream.sampleRate && stream.sampleRate !== result.sampleRate) ||
               (stream.channels && stream.channels !== result.channels) ||
               (stream.channelLayout && stream.channelLayout !== result.channelLayout))
         )
            throw new Error("The export changed the audio format. No output was published.");
         if (
            (type === "audio" || type === "subtitle") &&
            stream.language &&
            stream.language !== "und" &&
            storedLanguage(stream.language, extension) !== result.language
         )
            throw new Error(
               extension === ".mov"
                  ? "MOV cannot store the language of one of the tracks. Pick MP4 or MKV."
                  : "The export changed track language metadata. No output was published."
            );
         if (type === "audio" && stream.startTime !== undefined && result.startTime !== undefined) {
            const actualStart = Math.max(0, result.startTime);
            // MP4 stores where a track starts in whole milliseconds.
            const slack = Math.max(audioPacketDuration(stream, copiedAudio), ratio(stream.timeBase), ratio(result.timeBase)) * 2 + 0.001;
            const late = actualStart - firstSound(stream.startTime, cuts);
            // A source can hold a gap that its start time does not tell, such as a microphone that was switched on later.
            const silent = async () => quietTracks(core, source, cutsUntil(cuts, actualStart - slack), signal)(stream);
            if (Math.abs(late) > slack && !(await quiet(stream)) && (late < 0 || !(await silent())))
               throw new Error("The export moved an audio track. No output was published.");
         }
      }
   }
   const frameDuration = Math.max(0, ...cuts.map((cut) => secondsAt(source.clock, cut.frameDuration ?? 0)));
   const packetDuration = Math.max(0, ...expected.filter((stream) => stream.type === "audio").map((stream) => audioPacketDuration(stream, copiedAudio)));
   const tolerance = Math.max(frameDuration * 2, packetDuration * 2) + 0.002;
   const longer = actual.duration - duration;
   if (
      cuts.every((cut) => cut.execution === "trim") &&
      (longer > tolerance ||
         (longer < -tolerance &&
            !(await runsOut(
               core,
               source,
               cuts,
               expected.filter((stream) => stream.type === "audio"),
               actual,
               tolerance,
               signal
            ))))
   )
      throw new Error("The exported duration does not match the selected clips. No output was published.");
   if (cuts.every((cut) => cut.frameCount !== undefined)) await verifyTiming(core, source, cuts, actual, signal);
}

/** Whether an export is shorter only because its source claims to run on after its last frame and sound. */
async function runsOut(
   core: MediaCore,
   source: ProbedSource,
   cuts: CutAnalysis[],
   tracks: MediaStream[],
   actual: ProbedSource,
   tolerance: number,
   signal?: AbortSignal
): Promise<boolean> {
   const { frames } = await frameIndex(source, signal);
   const { clip, range } = cuts.at(-1)!;
   if (range.end < framesEnd(source, frames)) return false;
   const missing = cuts.reduce((sum, cut) => sum + cut.clip.end - cut.clip.start, 0) - actual.duration;
   const lastFrame = secondsAt(source.clock, frames[frames.length - 1]!);
   if (clip.end - missing + tolerance < lastFrame) return false;
   const tail = [{ ...cuts.at(-1)!, clip: { ...clip, start: clip.end - missing + tolerance } }];
   const quiet = quietTracks(core, source, tail, signal);
   return (await Promise.all(tracks.map((stream) => quiet(stream)))).every(Boolean);
}

/** Where a track that starts at `time` in the source starts in clips played back to back. */
function firstSound(time: number, cuts: CutAnalysis[]): number {
   let offset = 0;
   for (const { clip } of cuts) {
      if (clip.end > time) return offset + Math.max(0, time - clip.start);
      offset += clip.end - clip.start;
   }
   return offset;
}

/** The clips that play before `time` in the export, the last one cut off there. */
function cutsUntil(cuts: CutAnalysis[], time: number): CutAnalysis[] {
   let left = time;
   return cuts.flatMap((cut) => {
      const { start, end } = cut.clip;
      const length = Math.min(left, end - start);
      left -= end - start;
      return length > 0 ? [{ ...cut, clip: { ...cut.clip, end: start + length } }] : [];
   });
}

/** Tells whether a track has nothing to play in the clips, such as a microphone that was switched on later. `before` is how far ahead of a clip to look. */
type Quiet = (stream: MediaStream, before?: number) => Promise<boolean>;
function quietTracks(core: MediaCore, source: ProbedSource, cuts: CutAnalysis[], signal?: AbortSignal): Quiet {
   return async (stream, before = 0) => {
      for (const { clip } of cuts) {
         // A packet on the edge of a cut can round to either side.
         const [packets] = await packetHashes(core, readPath(source), [stream.index], { start: clip.start + 0.001 - before, end: clip.end - 0.001 }, signal);
         if (packets!.length) return false;
      }
      return true;
   };
}

/** MP4 leaves out a track that has nothing to play. */
async function storedTracks(tracks: MediaStream[], stored: number, quiet: Quiet): Promise<MediaStream[]> {
   if (tracks.length <= stored) return tracks;
   const empty = await Promise.all(tracks.map((track) => quiet(track)));
   if (tracks.length - empty.filter(Boolean).length === stored) return tracks.filter((_, index) => !empty[index]);
   // In a very short clip, one packet that started before it can be all there is to play.
   const silent = await Promise.all(tracks.map((track) => quiet(track, audioPacketDuration(track, true))));
   return tracks.filter((_, index) => !silent[index]);
}

/** Raw presentation times of the primary video, sorted. */
async function frameTimes(core: MediaCore, path: string, signal?: AbortSignal): Promise<Float64Array> {
   let times = new Float64Array(0);
   await core.call(
      "index",
      { path },
      {
         signal,
         onChunk: ({ meta, data }) => (times = doubles(data, 0, (meta as { count: number }).count)),
      }
   );
   return times;
}

/** Every output frame must sit where its source frame sat, so a dropped, doubled or moved frame fails the export. */
async function verifyTiming(core: MediaCore, source: ProbedSource, cuts: CutAnalysis[], actual: ProbedSource, signal?: AbortSignal): Promise<void> {
   // The source index is the one the cut was planned with, already cached, so a long transport stream is not scanned again.
   const [{ frames: sourceTimes }, outputTimes] = await Promise.all([frameIndex(source, signal), frameTimes(core, actual.path, signal)]);
   const expected: number[] = [];
   let offset = 0;
   for (const cut of cuts) {
      for (let index = lowerBound(sourceTimes, cut.range.start); index < sourceTimes.length && sourceTimes[index]! < cut.range.end; index++)
         expected.push(secondsAt(source.clock, sourceTimes[index]! - cut.range.start) + offset);
      offset += secondsAt(source.clock, cut.range.end - cut.range.start);
   }
   if (outputTimes.length !== expected.length) throw new Error("The exported frame count does not match the selected clips. No output was published.");
   // Containers round to their own clock, Matroska to whole milliseconds.
   const tolerance = 1.5 * Math.max(secondsAt(source.clock, 1), secondsAt(actual.clock, 1), 0.001);
   for (const [index, raw] of outputTimes.entries())
      if (Math.abs(secondsAt(actual.clock, raw) - expected[index]!) > tolerance)
         throw new Error("The export moved or dropped a video frame. No output was published.");
}

interface FrameCheck {
   source: number;
   output: number;
   encoded: boolean;
}
/** Copied frames must match the source bit for bit; encoded frames must keep the picture. */
async function verifyFrames(core: MediaCore, source: ProbedSource, cuts: CutAnalysis[], actual: ProbedSource, options: CutOptions): Promise<void> {
   const checks: FrameCheck[] = [];
   const clock = source.clock;
   const output = actual.clock;
   let offset = 0;
   for (const cut of cuts) {
      // The export writes source times minus the clip start, so positions need no container origin.
      const place = (time: number) => Math.round(((time - cut.range.start + offset) * clock.num * output.den) / (clock.den * output.num));
      for (const time of cut.checks?.copied ?? []) checks.push({ source: time + clock.origin, output: place(time), encoded: false });
      for (const time of cut.checks?.encoded ?? []) checks.push({ source: time + clock.origin, output: place(time), encoded: true });
      offset += cut.range.end - cut.range.start;
   }
   if (!checks.length) return;
   // In time order the engine reads each file once instead of returning to the keyframe for every check.
   checks.sort((a, b) => a.output - b.output);
   const frame = Math.max(1, ...cuts.map((cut) => cut.frameDuration ?? 0));
   const outputTolerance = Math.max(1, Math.floor((frame * clock.num * output.den) / (2 * clock.den * output.num)));
   const result = await core.call<{ checks: { found: boolean; match?: boolean }[] }>(
      "verify",
      {
         source: readPath(source),
         output: actual.path,
         sourceStream: source.primaryVideoIndex,
         outputStream: actual.primaryVideoIndex,
         checks: checks.map((check) => ({ ...check, outputTolerance })),
      },
      { signal: options.signal }
   );
   for (const [index, check] of checks.entries()) {
      const outcome = result.checks[index];
      if (outcome?.found && outcome.match) continue;
      if (check.encoded) throw new Error("An encoded boundary did not match the selected source frame. No output was published.");
      if (options.lossless && cuts.length > 1)
         throw new Error(
            "This video's clips can't be joined without re-encoding. Export them as separate clips or turn off Force lossless export. No output was published."
         );
      throw new Error(
         outcome?.found
            ? "This cut would damage the frames after it. Try a nearby cut or turn on Snap to keyframes. No output was published."
            : "Could not verify a frame at the cut. No output was published."
      );
   }
}

/** Normalized MD5 of each packet, per stream, in decode order. A range limits them to packets shown inside it. */
async function packetHashes(
   core: MediaCore,
   path: string,
   streams: number[],
   range: { start: number; end: number } | null,
   signal?: AbortSignal
): Promise<string[][]> {
   const hashes = streams.map(() => [] as string[]);
   await core.call(
      "hash",
      { path, streams, ...(range ? { range } : {}) },
      {
         signal,
         onChunk: ({ meta, data }) => {
            const list = hashes[(meta as { stream: number }).stream]!;
            for (let at = 0; at + 16 <= data.length; at += 16) list.push(data.toString("hex", at, at + 16));
         },
      }
   );
   return hashes;
}
export function isPacketSubsequence(part: readonly string[], whole: readonly string[]): boolean {
   let position = 0;
   for (const hash of part) {
      while (position < whole.length && whole[position] !== hash) position++;
      if (position === whole.length) return false;
      position++;
   }
   return true;
}

/**
 * Force lossless promises that every picture and sound packet in the output is an untouched
 * source packet. Hash each one and require the output to be the source's packets, in order,
 * with only the parts outside the cuts left out. PCM is skipped: containers regroup raw
 * samples into different packet sizes, and copying uncompressed audio cannot change it.
 */
async function verifyLosslessPackets(
   core: MediaCore,
   source: ProbedSource,
   output: ProbedSource,
   cuts: CutAnalysis[],
   audioTracks: number[] | undefined,
   signal?: AbortSignal
): Promise<void> {
   const quiet = quietTracks(core, source, cuts, signal);
   const pairs: { source: MediaStream; output: MediaStream }[] = [];
   const video = primaryVideo(source);
   const outputVideo = primaryVideo(output);
   if (video && outputVideo) pairs.push({ source: video, output: outputVideo });
   const outputAudio = audioStreams(output);
   const selected = audioStreams(source).filter((stream) => !audioTracks || audioTracks.includes(stream.index));
   (await storedTracks(selected, outputAudio.length, quiet)).forEach((stream, index) => {
      if (outputAudio[index] && !stream.codec.startsWith("pcm_")) pairs.push({ source: stream, output: outputAudio[index] });
   });
   if (!pairs.length) return;
   const exported = await packetHashes(
      core,
      output.path,
      pairs.map((pair) => pair.output.index),
      null,
      signal
   );
   const original = pairs.map(() => [] as string[]);
   for (const cut of cuts) {
      // A few seconds either side cover audio preroll and frames reordered across the cut.
      const range = { start: cut.clip.start - 3, end: cut.clip.end + 3 };
      const hashes = await packetHashes(
         core,
         readPath(source),
         pairs.map((pair) => pair.source.index),
         range,
         signal
      );
      hashes.forEach((list, index) => original[index]!.push(...list));
   }
   for (const [index, pair] of pairs.entries()) {
      if (!exported[index]!.length && pair.source.type === "audio" && (await quiet(pair.source))) continue;
      if (!exported[index]!.length || !isPacketSubsequence(exported[index]!, original[index]!))
         throw new Error(`The exported ${pair.source.type} is not an exact copy of the source, so the export is not fully lossless. No output was published.`);
   }
}
