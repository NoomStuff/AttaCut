import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { runMedia } from "../../media-cli.ts";
import { colorLabels, decode, details, hear, packets, psnr, secondOpinion, seekTo, sound } from "./decode.ts";
import type { Decoded, Details, Packet, Sound, Stream } from "./decode.ts";
import type { Random } from "./random.ts";

/** One thing that is wrong with an export. `kind` stays the same while a case shrinks. */
export interface Fault {
   kind: string;
   message: string;
}
export interface Range {
   start: number;
   end: number;
}
/** The source as ffmpeg sees it, with times counted from the container's start. */
export interface Reference {
   path: string;
   details: Details;
   video: Stream;
   origin: number;
   duration: number;
   decoded: Decoded;
   packets: Packet[];
   labels: Set<string>;
   sounds: Map<number, Promise<Sound>>;
   /** Whether a second decoder agrees with ffmpeg on the source itself. */
   agrees: boolean;
   close: () => Promise<void>;
}
export interface Expectation {
   /** What the user selected, joined where clips touch, in order. */
   selected: Range[];
   /** What the app said it would export for each of them. */
   planned: (Range & { encodedSeconds: number })[];
   lossless: boolean;
   audioTracks: number[] | null;
   mp4: boolean;
}
export interface Measurements {
   frames: number;
   encoded: number;
   worst: number;
   seconds: number;
}

const tick = (stream: Stream) => {
   const [num, den] = stream.time_base.split("/").map(Number);
   return num! / den!;
};
const isPicture = (stream: Stream) => stream.codec_type === "video" && !stream.disposition["attached_pic"];
const ofType = (file: Details, type: string) => file.streams.filter((stream) => (type === "video" ? isPicture(stream) : stream.codec_type === type));

export async function readReference(path: string, folder: string, hardware: boolean): Promise<Reference> {
   const work = await mkdtemp(join(folder, "source-"));
   const info = await details(path);
   const video = ofType(info, "video")[0]!;
   const origin = Number(info.format.start_time) || 0;
   const decoded = await decode(path, info, video, join(work, "raw"));
   for (const picture of decoded.pictures) picture.time -= origin;
   const list = (await packets(path)).map((packet) => ({ ...packet, pts: packet.pts - origin }));
   // Transport streams wrap AAC in ADTS headers that other containers leave out.
   if (/\.m?ts$/.test(path) && info.streams.some((stream) => stream.codec_name === "aac")) {
      const copy = join(work, "audio.mkv");
      await runMedia("ffmpeg", ["-v", "error", "-nostdin", "-y", "-i", path, "-map", "0:a", "-c", "copy", copy]);
      const bare = await packets(copy);
      for (const [index, stream] of ofType(info, "audio").entries()) {
         const hashes = bare.filter((packet) => packet.stream === index);
         list.filter((packet) => packet.stream === stream.index).forEach((packet, at) => (packet.hash = hashes[at]?.hash ?? packet.hash));
      }
   }
   const second = await secondOpinion(path, video, hardware);
   // FFmpeg adds up the lengths of the frames for MP4, so a file that misses some seems to end before its last one is over.
   const last = decoded.pictures.at(-1)?.time ?? 0;
   const lastLength = list.find((packet) => packet.stream === video.index && Math.abs(packet.pts - last) < 0.0005)?.duration ?? 0;
   const stated = Number(info.format.duration);
   const hidden = list.some((packet) => packet.stream === video.index && packet.silent && packet.pts > last);
   return {
      path,
      details: info,
      video,
      origin,
      // FFmpeg writes the time a Matroska file ends as its length, also when the clock starts late.
      duration:
         origin > 0 && /\.(mkv|webm)$/.test(path)
            ? list.reduce((end, packet) => Math.max(end, packet.pts + packet.duration), 0)
            : last > stated - 0.0005 && !hidden
              ? last + lastLength
              : stated,
      decoded,
      packets: list,
      labels: await colorLabels(path, video),
      sounds: new Map(),
      agrees: second !== null && samePictures(second, decoded),
      close: async () => {
         await decoded.close();
         await rm(work, { recursive: true, force: true });
      },
   };
}
const samePictures = (hashes: string[], { pictures }: Decoded) =>
   hashes.length === pictures.length && hashes.every((hash, index) => hash === pictures[index]!.hash);
async function sameFile(one: string, other: string): Promise<boolean> {
   const [first, second] = await Promise.all([stat(one), stat(other)]);
   if (first.size !== second.size) return false;
   const [left, right] = await Promise.all(
      [one, other].map(async (path) => {
         const hash = createHash("md5");
         for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
         return hash.digest("hex");
      })
   );
   return left === right;
}

/** The picture nearest to a time, as the timeline snaps it; the number of pictures for the end of the file. */
export function pictureAt(reference: Pick<Reference, "decoded" | "duration">, time: number): number {
   const { pictures } = reference.decoded;
   if (time >= reference.duration - 0.0001) return pictures.length;
   const after = pictures.findIndex((picture) => picture.time >= time - 1e-7);
   if (after < 0) return time - pictures.at(-1)!.time < (reference.duration - pictures.at(-1)!.time) / 2 ? pictures.length - 1 : pictures.length;
   return after > 0 && time - pictures[after - 1]!.time <= pictures[after]!.time - time ? after - 1 : after;
}

/** Decoders note the jump in H.264 picture numbers, and old pictures they let go, where an open keyframe follows encoded frames. Every picture still matches. */
const harmless = /mmco: unref short failure|illegal short term buffer state|number of reference frames .* exceeds max/;
/**
 * Encoded frames use CRF 16 or quantizer 2, which keeps generated and real pictures above this. A picture from a wrong
 * moment, a missing reference or a color shift lands below 30 dB.
 */
const lowestQuality = 34;
const nearlyEqual = 42;

export async function checkExport(
   reference: Reference,
   output: string,
   expected: Expectation,
   random: Random,
   hardware: boolean
): Promise<{ faults: Fault[]; measured: Measurements }> {
   const faults: Fault[] = [];
   const add = (kind: string, message: string) => void (faults.some((fault) => fault.kind === kind) || faults.push({ kind, message }));
   const info = await details(output);
   const video = ofType(info, "video")[0];
   const measured: Measurements = { frames: 0, encoded: 0, worst: Infinity, seconds: 0 };
   if (!video) return { faults: [{ kind: "tracks", message: "The export has no video track." }], measured };

   const { pictures } = reference.decoded;
   const ranges = expected.planned.map((range, index) => {
      const selected = expected.selected[index];
      const wanted = selected && { first: pictureAt(reference, selected.start), last: pictureAt(reference, selected.end) };
      return { ...range, first: pictureAt(reference, range.start), last: pictureAt(reference, range.end), wanted };
   });
   for (const { first, last, wanted } of ranges) {
      if (!wanted) continue;
      // A lossless clip starts on the next keyframe when the one before it is hidden by an edit list.
      const keyed = reference.packets.some(
         (packet) => packet.stream === reference.video.index && packet.key && !packet.silent && packet.pts <= pictures[wanted.first]!.time + 1e-6
      );
      if (expected.lossless ? (keyed && first > wanted.first) || last < wanted.last : first !== wanted.first || last !== wanted.last)
         add("plan", `Frames ${wanted.first} to ${wanted.last} were selected, the app planned ${first} to ${last}.`);
   }

   if (ranges.length === 1 && ranges[0]!.first === 0 && ranges[0]!.last === pictures.length && (await sameFile(reference.path, output)))
      return { faults, measured };

   const tolerance = tick(reference.video) + tick(video) + 1e-5;
   const wanted: { picture: number; time: number; clip: number }[] = [];
   let offset = 0;
   const clips = ranges.map((range, number) => {
      const clip = { ...range, offset };
      for (let index = range.first; index < range.last; index++)
         wanted.push({ picture: index, time: offset + pictures[index]!.time - range.start, clip: number });
      offset += range.end - range.start;
      return clip;
   });
   measured.seconds = offset;

   const size = reference.decoded.frameSize;
   const differing = clips.map(() => 0);
   const decoded = await decode(output, info, video, join(dirname(reference.path), `${basename(output)}-${randomUUID()}.raw`));
   try {
      for (const [index, { hash }] of decoded.pictures.entries()) {
         const want = wanted[index];
         if (!want || decoded.frameSize !== size || hash === pictures[want.picture]!.hash) continue;
         const [picture, original] = await Promise.all([decoded.read(index), reference.decoded.read(want.picture)]);
         measured.encoded++;
         const next = pictures[want.picture + 1]?.time ?? reference.duration;
         differing[want.clip]! += next - pictures[want.picture]!.time;
         const quality = psnr(picture, original, video.pix_fmt!);
         measured.worst = Math.min(measured.worst, quality);
         const name = `Output frame ${index} (source frame ${want.picture})`;
         if (quality < lowestQuality) add("quality", `${name} matches its source frame at only ${quality.toFixed(1)} dB.`);
         // In a still scene an encoder skips changes nobody can see, and the frame before matches about as well.
         for (const other of quality < nearlyEqual ? [want.picture - 1, want.picture + 1] : []) {
            if (!pictures[other] || pictures[other].hash === pictures[want.picture]!.hash) continue;
            if (psnr(picture, await reference.decoded.read(other), video.pix_fmt!) > quality + 1) add("order", `${name} shows source frame ${other}.`);
         }
      }
   } finally {
      await decoded.close();
   }
   measured.frames = decoded.pictures.length;
   if (decoded.frameSize !== size) add("tracks", "The export changed the picture size or format.");
   if (decoded.pictures.length !== wanted.length) {
      const known = new Map(pictures.map((picture, index) => [picture.hash, index]));
      const shown = decoded.pictures.map((picture) => known.get(picture.hash) ?? -1);
      const missing = wanted.filter(({ picture }, index) => shown[index] !== picture && !shown.includes(picture)).map(({ picture }) => picture);
      add(
         "count",
         `${wanted.length} frames were selected, the export shows ${decoded.pictures.length}. Not seen unchanged: ${missing.slice(0, 12).join(", ")}.`
      );
   }
   for (const [index, picture] of decoded.pictures.entries()) {
      const want = wanted[index];
      if (want && Math.abs(picture.time - want.time) > tolerance) {
         add("timing", `Output frame ${index} shows at ${picture.time.toFixed(5)}s instead of ${want.time.toFixed(5)}s.`);
         break;
      }
   }
   for (const [index, clip] of clips.entries())
      if (differing[index]! > clip.encodedSeconds + tolerance)
         add("copied", `Clip ${index + 1} changed ${differing[index]!.toFixed(3)}s of pictures, the app planned to encode ${clip.encodedSeconds.toFixed(3)}s.`);
   const known = new Set(reference.decoded.warnings);
   const problem = decoded.warnings.find((line) => /\[(error|fatal)\]/.test(line) && !known.has(line) && !harmless.test(line));
   if (problem) add("warnings", `Decoding the export says: ${problem}`);

   if (reference.agrees) {
      const second = await secondOpinion(output, video, hardware);
      if (second !== null && !samePictures(second, decoded)) {
         const broken = second.findIndex((hash, index) => hash !== decoded.pictures[index]?.hash);
         add("decoder", `Another decoder shows ${second.length} pictures, and other ones from output frame ${broken}.`);
      }
   }
   for (const label of await colorLabels(output, video))
      // A video cut at a keyframe that is hidden now can have none left to compare with.
      if (reference.labels.size && !reference.labels.has(label))
         add("labels", `Part of the export is labeled ${label} instead of ${[...reference.labels].join(" or ")}.`);

   // Players seek, and what they show from there must be the same pictures. A seek may land a few frames past its target:
   // FFmpeg looks a keyframe up by its decode time in MP4.
   const joins = clips.slice(1).map((clip) => wanted.findIndex(({ time }) => time >= clip.offset - 1e-6));
   const targets = [0, ...joins, random.between(0, wanted.length - 1), random.between(0, wanted.length - 1), wanted.length - 1];
   const hashes = decoded.pictures.map((picture) => picture.hash);
   for (const target of new Set(targets.filter((index) => index >= 0 && decoded.pictures[index]))) {
      const time = decoded.pictures[target]!.time;
      const before = target ? (time - decoded.pictures[target - 1]!.time) / 3 : 0;
      const shown = await seekTo(output, video, Math.max(0, time - (Number(info.format.start_time) || 0) - before), 3);
      if (!hashes.some((_, index) => index >= target && shown.every((hash, at) => hash === hashes[index + at]))) {
         const broken = shown.findIndex((hash) => !hashes.includes(hash));
         add("seek", `Seeking to output frame ${target} at ${time.toFixed(4)}s shows ${broken < 0 ? "frames out of order" : `a damaged frame ${broken}`}.`);
         break;
      }
   }

   compareTracks(reference, info, expected, add);
   await compareAudio(reference, output, info, clips, expected, add);
   if (ofType(reference.details, "subtitle").length) await compareSubtitles(reference, output, clips, add);
   compareChapters(reference, info, clips, add);
   // Players stop at the length a file claims. The last frame lasts until the cut, or as long as the source's own last one.
   const length = Number(info.format.duration);
   const shortest = ranges.at(-1)!.last < pictures.length ? offset : (wanted.at(-1)?.time ?? 0);
   // MP4 headers count whole milliseconds.
   if (length < shortest - tolerance - 0.001 || length > offset + 0.15)
      add("duration", `The export lasts ${length.toFixed(3)}s instead of ${offset.toFixed(3)}s.`);
   return { faults, measured };
}

type Add = (kind: string, message: string) => void;
type Clip = Range & { offset: number };

const trackFields = [
   ...["codec_name", "width", "height", "pix_fmt", "sample_aspect_ratio", "color_range", "color_space", "color_transfer", "color_primaries"],
   ...["chroma_location", "field_order", "sample_rate", "channels", "channel_layout"],
];
/** Written by the muxer itself, not by whoever made the recording. */
const muxerTags = /^(encoder|duration|major_brand|minor_version|compatible_brands|handler_name|vendor_id|bps|number_of_|_statistics|creation_time|software)/i;
/** MP4 calls a track's title its name. */
const meaning = (tags: Record<string, string> = {}) =>
   Object.fromEntries(Object.entries(tags).map(([key, value]) => [key.toLowerCase() === "name" ? "title" : key.toLowerCase(), value]));

function compareTracks(reference: Reference, info: Details, expected: Expectation, add: Add): void {
   for (const type of ["video", "audio", "subtitle", "attachment"]) {
      const after = ofType(info, type);
      const before = type === "audio" ? keptAudio(reference, expected, after.length) : ofType(reference.details, type);
      if (before.length !== after.length) {
         add("tracks", `${before.length} ${type} tracks were kept, the export has ${after.length}.`);
         continue;
      }
      for (const [index, stream] of before.entries()) {
         const result = after[index]!;
         for (const field of trackFields) {
            const value = stream[field];
            if (type === "subtitle" || value === undefined || ["unknown", "unspecified", "0:1", "N/A"].includes(String(value))) continue;
            // Not every container stores a layout, and one or two channels leave no doubt.
            if (field === "channel_layout" && result[field] === undefined && ["mono", "stereo"].includes(String(value))) continue;
            // Limited range is what a player assumes, and Matroska calls all video progressive.
            if (field === "color_range" && value === "tv" && result[field] === undefined) continue;
            if (field === "field_order" && value === "progressive" && reference.details.format.format_name !== info.format.format_name) continue;
            if (field === "sample_aspect_ratio" && value === "1:1" && result[field] === undefined) continue;
            // MP4 has one name for MP2 and MP3.
            if (field === "codec_name" && value === "mp2" && expected.mp4 && result[field] === "mp3") continue;
            if (String(result[field]) !== String(value))
               add(`track ${field}`, `${type} ${index + 1} has ${field} ${String(result[field])} instead of ${String(value)}.`);
         }
         const angle = (item: Stream) => item.side_data_list?.find((data) => "rotation" in data)?.["rotation"] ?? 0;
         if (angle(stream) !== angle(result)) add("rotation", `The export is rotated by ${String(angle(result))} instead of ${String(angle(stream))}.`);
         const tags = meaning(result.tags);
         for (const [key, value] of Object.entries(meaning(stream.tags)))
            // MOV has its own codes for some languages.
            if (key === "language" && tags[key] && { deu: "ger", nld: "dut" }[value] === tags[key]) continue;
            else if (!muxerTags.test(key) && !(key === "language" && value === "und") && tags[key] !== value)
               add(`track tag ${key}`, `${type} ${index + 1} has ${key} ${tags[key]} instead of ${value}.`);
         for (const [key, value] of Object.entries(stream.disposition))
            if (value && !result.disposition[key]) add(`disposition ${key}`, `${type} ${index + 1} is no longer marked ${key}.`);
      }
   }
   const tags = meaning(info.format.tags);
   for (const [key, value] of Object.entries(meaning(reference.details.format.tags)))
      if (!muxerTags.test(key) && tags[key] !== value) add(`tag ${key}`, `The export's ${key} is ${tags[key]} instead of ${value}.`);
}

/** The audio tracks an export has to hold. MP4 and MOV leave out one that has nothing to play in the clips. */
function keptAudio(reference: Reference, expected: Expectation, stored: number): Stream[] {
   const kept = ofType(reference.details, "audio").filter((stream) => !expected.audioTracks || expected.audioTracks.includes(stream.index));
   if (kept.length <= stored || !expected.mp4) return kept;
   const plays = (stream: Stream) => {
      const list = reference.packets.filter((packet) => packet.stream === stream.index);
      // A fragmented MP4 stretches the packet before a gap, but it does not play any longer.
      const longest = list.map((packet) => packet.duration).sort((a, b) => a - b)[list.length >> 1] ?? 0;
      return list.some((packet) =>
         expected.planned.some((clip) => packet.pts < clip.end - 0.002 && packet.pts + Math.min(packet.duration, longest) > clip.start + 0.002)
      );
   };
   return kept.filter(plays);
}

const losslessAudio = (codec: string) => codec.startsWith("pcm_") || ["flac", "alac"].includes(codec);

async function compareAudio(reference: Reference, output: string, info: Details, clips: Clip[], expected: Expectation, add: Add): Promise<void> {
   const after = ofType(info, "audio");
   const before = keptAudio(reference, expected, after.length);
   if (!before.length || before.length !== after.length) return;
   const written = await packets(output);
   for (const [index, stream] of before.entries()) {
      const result = after[index]!;
      // FFmpeg gives some AC-3 packets of a program stream a time one packet late, so their times cannot be judged.
      const timed = !/\.(mpg|vob)$/i.test(reference.path);
      if (timed) await compareHearing(reference, output, stream, index, clips, add);
      // MP4 edit lists count whole milliseconds.
      const slack = tick(stream) + tick(result) + tick(reference.video) + 0.001;
      if (losslessAudio(stream.codec_name)) {
         let original = reference.sounds.get(stream.index);
         if (!original) reference.sounds.set(stream.index, (original = sound(reference.path, stream)));
         // Without encoding only whole packets can be joined, so the sound of later clips is up to half a packet off.
         const packet = written.find((item) => item.stream === result.index)?.duration ?? 0;
         const joined = expected.lossless && clips.length > 1 ? packet / 2 : 0;
         compareSamples(await original, await sound(output, result), clips, reference.origin, slack + joined, expected.lossless ? 0.15 : 0, index, add);
         continue;
      }
      const source = reference.packets.filter((packet) => packet.stream === stream.index);
      const copies = written.filter((packet) => packet.stream === result.index);
      // MP4 mutes the packet or two it keeps from before the cut, and Opus always needs a few milliseconds to start.
      const muted = Number(result["start_time"]) - (copies[0]?.pts ?? 0);
      if (copies.length && !expected.mp4 && stream.codec_name !== "opus" && muted > slack)
         add("audio muted", `Audio ${index + 1} starts with ${muted.toFixed(3)}s muted.`);
      const drift = timed && slippedSound(result, copies, clips, slack);
      if (drift)
         add(
            "audio drift",
            `Audio ${index + 1} plays ${(drift.late * 1000).toFixed(1)} ms late at ${drift.time.toFixed(2)}s in a player that joins packets back to back.`
         );
      const places = new Map<string, number[]>();
      for (const copy of copies) places.set(copy.hash, [...(places.get(copy.hash) ?? []), copy.pts]);
      const allowed = new Map<string, number[]>();
      for (const clip of clips)
         for (const packet of source) {
            const time = packet.pts - clip.start + clip.offset;
            if (packet.pts >= clip.end || packet.pts + 3 * packet.duration < clip.start) continue;
            allowed.set(packet.hash, [...(allowed.get(packet.hash) ?? []), time]);
            if (packet.pts < clip.start + slack || packet.pts + packet.duration > clip.end - slack) continue;
            const found = places.get(packet.hash);
            if (!found) add("audio missing", `Audio ${index + 1} lost the packet at ${packet.pts.toFixed(4)}s of the source.`);
            else if (!found.some((place) => Math.abs(place - time) <= slack))
               add(
                  "audio sync",
                  `Audio ${index + 1} plays the packet of ${packet.pts.toFixed(4)}s at ${found.map((place) => place.toFixed(4)).join(", ")}s instead of ${time.toFixed(4)}s.`
               );
         }
      for (const copy of copies) {
         const times = allowed.get(copy.hash);
         if (!times) add("audio extra", `Audio ${index + 1} has a packet at ${copy.pts.toFixed(4)}s that was not selected.`);
         else if (!copy.silent && !times.some((time) => Math.abs(copy.pts - time) <= slack))
            add("audio sync", `Audio ${index + 1} has a packet at ${copy.pts.toFixed(4)}s that belongs at ${times[0]!.toFixed(4)}s.`);
      }
   }
}

/**
 * Browsers play sound packets back to back and ignore small gaps and overlaps between them, so what a join adds or leaves
 * out has to even out. A gap of more than a packet is in the source itself.
 */
function slippedSound(stream: Stream, copies: Packet[], clips: Clip[], slack: number): { time: number; late: number } | null {
   // Matroska rounds lengths to milliseconds, which adds up over a clip, so only codecs with packets of one known length count.
   const samples = { aac: String(stream["profile"]).startsWith("HE-AAC") ? 2048 : 1024, mp3: 1152, mp2: 1152, ac3: 1536 }[stream.codec_name];
   if (!samples) return null;
   const length = samples / Number(stream.sample_rate);
   let played = copies[0]?.pts ?? 0;
   for (const { pts } of copies) {
      const late = played - pts;
      if (late < -length - slack) played = pts;
      else if (clips.length > 1 && Math.abs(late) > length / 2 + slack) return { time: pts, late };
      played += length;
   }
   return null;
}

/** Listens to the start and the end of the export, as decoded sound. The packets in between are checked one by one. */
async function compareHearing(reference: Reference, output: string, stream: Stream, index: number, clips: Clip[], add: Add): Promise<void> {
   const track = ofType(reference.details, "audio").indexOf(stream);
   const opening = reference.packets.find((packet) => packet.stream === stream.index);
   const begins = opening?.pts ?? Infinity;
   // Copied sound moves by up to half a packet where clips join, in samples at 8 kHz.
   const hearable = Math.max(12, (opening?.duration ?? 0) * 500 + 1) * 8;
   // The first packets after a cut lack the one they overlap with.
   const edge = 0.08;
   const last = clips.at(-1)!;
   for (const [clip, at] of [[clips[0]!, edge] as const, [last, Math.max(edge, last.end - last.start - 2 - edge)] as const]) {
      const length = clip.end - clip.start;
      // FFmpeg puts the first sound of a transport stream at the wrong time when it seeks to before it.
      if (length < 0.5 || begins > clip.start) continue;
      const count = Math.floor(Math.min(2, length - at - edge) * 8000);
      const want = await hear(reference.path, track, clip.start + at, clip.start);
      if (want.every((sample) => Math.abs(sample) < 0.0005)) continue;
      const match = bestShift(want, await hear(output, index, clip.offset + at, clip.offset), count);
      if (match && (Math.abs(match.shift) > hearable || match.likeness < 0.5))
         add(
            "hearing",
            `Audio ${index + 1} sounds ${((match.shift / 8000) * 1000).toFixed(1)} ms off at ${(clip.offset + at).toFixed(2)}s, ${(match.likeness * 100).toFixed(0)}% alike.`
         );
   }
}
/** How far one recording lies behind another, in samples, or null when there is nothing to hear. */
function bestShift(want: Float32Array, have: Float32Array, count: number): { shift: number; likeness: number } | null {
   const reach = Math.min(800, Math.floor(count / 4));
   const energy = (data: Float32Array, from: number, to: number) => {
      let sum = 0;
      for (let at = from; at < to; at++) sum += (data[at] ?? 0) ** 2;
      return sum;
   };
   const [from, to] = [reach, count - reach];
   const wanted = energy(want, from, to);
   if (wanted / (to - from) < 1e-7) return null;
   let best = { shift: 0, likeness: -1 };
   for (let step = 0; step <= 2 * reach; step++) {
      const shift = step % 2 ? -(step + 1) / 2 : step / 2;
      let sum = 0;
      for (let at = from; at < to; at++) sum += (want[at] ?? 0) * (have[at + shift] ?? 0);
      const likeness = sum / Math.sqrt(wanted * energy(have, from + shift, to + shift) || 1);
      if (likeness > best.likeness + 1e-4) best = { shift, likeness };
      if (step === 0 && likeness > 0.995) break;
   }
   return best;
}

/** Samples from a moment on, silent where the track has none. */
function samplesAt(track: Sound, start: number, count: number): Buffer {
   const result = Buffer.alloc(count * track.frameBytes);
   for (const run of track.runs) {
      const at = Math.round(run.start * track.rate) - start;
      const length = run.data.length / track.frameBytes;
      const from = Math.max(0, at);
      const to = Math.min(count, at + length);
      if (to > from) run.data.copy(result, from * track.frameBytes, (from - at) * track.frameBytes, (to - at) * track.frameBytes);
   }
   return result;
}
function compareSamples(original: Sound, exported: Sound, clips: Clip[], origin: number, slack: number, edge: number, index: number, add: Add): void {
   if (original.frameBytes !== exported.frameBytes || original.rate !== exported.rate) return add("audio format", `Audio ${index + 1} changed its format.`);
   const { rate, frameBytes } = original;
   const shifts = Math.ceil(slack * rate) + 1;
   const margin = shifts + Math.ceil(edge * rate);
   for (const [number, clip] of clips.entries()) {
      const count = Math.round((clip.end - clip.start) * rate) - 2 * margin;
      if (count <= 0) continue;
      const want = samplesAt(original, Math.round((clip.start + origin) * rate) + margin, count);
      const have = samplesAt(exported, Math.round(clip.offset * rate) + margin - shifts, count + 2 * shifts);
      // The sound can end or start inside the clip, where rounding moves the silence by the same shift.
      let best = false;
      for (let shift = 0; shift <= 2 * shifts && !best; shift++) best = want.equals(have.subarray(shift * frameBytes, (shift + count) * frameBytes));
      if (!best) {
         const first = Array.from({ length: count }, (_, at) => at).find(
            (at) => want.compare(have, (at + shifts) * frameBytes, (at + shifts + 1) * frameBytes, at * frameBytes, (at + 1) * frameBytes) !== 0
         );
         add(
            "samples",
            `Audio ${index + 1} does not hold the samples of clip ${number + 1}; the first difference is ${(((first ?? 0) + margin) / rate).toFixed(4)}s into it.`
         );
      }
   }
}

interface Cue extends Range {
   text: string;
}
async function cues(path: string): Promise<Cue[]> {
   const text = await runMedia("ffmpeg", ["-v", "error", "-nostdin", "-copyts", "-i", path, "-map", "0:s:0", "-f", "srt", "-"]);
   const seconds = (value: string) => value.split(/[:,]/).reduce((sum, part, index) => sum + Number(part) * [3600, 60, 1, 0.001][index]!, 0);
   return [...text.matchAll(/(\d+:\d+:\d+,\d+) --> (\d+:\d+:\d+,\d+)\r?\n(.*)/g)].map((match) => ({
      start: seconds(match[1]!),
      end: seconds(match[2]!),
      text: match[3]!,
   }));
}
const noText = `MD5:${createHash("md5").update(Buffer.alloc(2)).digest("hex")}`;
async function compareSubtitles(reference: Reference, output: string, clips: Clip[], add: Add): Promise<void> {
   const [written, exported] = await Promise.all([cues(reference.path), cues(output)]);
   // An MP4 edit list can hide captions, which ffmpeg shows anyway. Captions without text only fill the gaps.
   const stream = ofType(reference.details, "subtitle")[0]!.index;
   const packets = reference.packets.filter((packet) => packet.stream === stream && packet.hash !== noText);
   const original =
      packets.length === written.length
         ? written
              .map((cue, index) => ({
                 text: cue.text,
                 start: packets[index]!.pts + reference.origin,
                 end: packets[index]!.pts + packets[index]!.duration + reference.origin,
              }))
              .filter((_, index) => !packets[index]!.silent)
         : written;
   const expected = clips.flatMap((clip) =>
      original
         .map((cue) => ({ text: cue.text, start: Math.max(clip.start, cue.start - reference.origin), end: Math.min(clip.end, cue.end - reference.origin) }))
         .filter((cue) => cue.end > cue.start)
         .map((cue) => ({ text: cue.text, start: cue.start - clip.start + clip.offset, end: cue.end - clip.start + clip.offset }))
   );
   const list = (all: Cue[]) => all.map((cue) => `${cue.text} ${cue.start.toFixed(3)}-${cue.end.toFixed(3)}`).join("; ");
   // A caption that only just touches a clip can round away.
   const lasting = (cue: Cue) => cue.end - cue.start > 0.012;
   const among = (all: Cue[]) => (cue: Cue) =>
      all.some((other) => other.text === cue.text && Math.abs(other.start - cue.start) <= 0.004 && Math.abs(other.end - cue.end) <= 0.004);
   if (exported.length > expected.length || !expected.filter(lasting).every(among(exported)) || !exported.filter(lasting).every(among(expected)))
      add("subtitles", `The captions are ${list(exported)} instead of ${list(expected)}.`);
}
function compareChapters(reference: Reference, info: Details, clips: Clip[], add: Add): void {
   const expected = clips.flatMap((clip) =>
      reference.details.chapters
         .map((chapter) => ({
            title: chapter.tags?.["title"],
            start: Math.max(clip.start, Number(chapter.start_time) - reference.origin),
            end: Math.min(clip.end, Number(chapter.end_time) - reference.origin),
         }))
         .filter((chapter) => chapter.end - chapter.start > 0.002)
         .map((chapter) => ({ ...chapter, start: chapter.start - clip.start + clip.offset, end: chapter.end - clip.start + clip.offset }))
   );
   const actual = info.chapters
      .map((chapter) => ({ title: chapter.tags?.["title"], start: Number(chapter.start_time), end: Number(chapter.end_time) }))
      .filter((chapter) => chapter.end - chapter.start > 0.002);
   const list = (all: { title: string | undefined; start: number; end: number }[]) =>
      all.map((chapter) => `${chapter.title} ${chapter.start.toFixed(3)}-${chapter.end.toFixed(3)}`).join("; ");
   if (
      actual.length !== expected.length ||
      actual.some((chapter, index) => chapter.title !== expected[index]!.title || Math.abs(chapter.start - expected[index]!.start) > 0.004)
   )
      add("chapters", `The chapters are ${list(actual)} instead of ${list(expected)}.`);
}
