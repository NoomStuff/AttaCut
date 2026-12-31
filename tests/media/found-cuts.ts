import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { configureTrash } from "../../src/main/media/trash.ts";
import { attempt } from "./random-cuts/attempt.ts";
import type { Case } from "./random-cuts/cases.ts";
import type { SourceSpec } from "./random-cuts/source.ts";

/** Exports that `bun run test:random` once found broken. Each names only what it takes to break. */
const found: { name: string; source?: Partial<SourceSpec>; cut: Partial<Case> & Pick<Case, "clips">; refused?: string }[] = [
   { name: "A clip of a single frame", cut: { clips: [{ first: 40, last: 41, nudge: 0 }] } },
   { name: "The name of an MP4 audio track", source: { audio: [{ codec: "aac", late: 0, early: 0 }] }, cut: { clips: [{ first: 30, last: 60, nudge: 0 }] } },
   {
      name: "The name of an MP4 audio track in MKV",
      source: { audio: [{ codec: "aac", late: 0, early: 0 }] },
      cut: { clips: [{ first: 30, last: 60, nudge: 0 }], container: ".mkv" },
   },
   {
      name: "32-bit FLAC samples",
      source: { container: ".mkv", audio: [{ codec: "flac32", late: 0, early: 0 }] },
      cut: { clips: [{ first: 40, last: 70, nudge: 0 }] },
   },
   {
      name: "A clip before the microphone starts, in MP4",
      source: {
         audio: [
            { codec: "aac", late: 2, early: 0 },
            { codec: "aac", late: 0, early: 0 },
         ],
      },
      cut: { clips: [{ first: 10, last: 40, nudge: 0 }] },
   },
   {
      name: "A clip after the microphone stops, in MKV",
      source: { container: ".mkv", audio: [{ codec: "aac", late: 0, early: 2 }] },
      cut: { clips: [{ first: 60, last: 80, nudge: 0 }] },
   },
   {
      name: "A lossless clip before the microphone starts",
      source: {
         audio: [
            { codec: "aac", late: 2.5, early: 0 },
            { codec: "aac", late: 0, early: 0 },
         ],
      },
      cut: { clips: [{ first: 30, last: 50, nudge: 0 }], lossless: true },
   },
   { name: "The length of a cut on a keyframe", source: { bframes: 3 }, cut: { clips: [{ first: 30, last: 60, nudge: 0 }] } },
   { name: "A last frame that stays up for a second", source: { timing: "pause", bframes: 3 }, cut: { clips: [{ first: 10, last: 45, nudge: 0 }] } },
   {
      name: "A last frame that stays up for a second, in MKV",
      source: { container: ".mkv", timing: "pause" },
      cut: { clips: [{ first: 10, last: 45, nudge: 0 }] },
   },
   { name: "Captions stored after the pictures", source: { fragmented: true, subtitles: true }, cut: { clips: [{ first: 25, last: 50, nudge: 0 }] } },
   {
      name: "An MKV whose clock starts late, cut up to its end",
      source: { container: ".mkv", origin: 3.337 },
      cut: { clips: [{ first: 50, last: 90, nudge: 0 }] },
   },
   {
      name: "Interlaced H.264 with an open keyframe and short frame numbers",
      source: { rate: "120", frames: 240, gop: 60, bframes: 8, openGop: true, extra: "bff=1" },
      cut: { clips: [{ first: 142, last: 185, nudge: 0 }] },
   },
   {
      name: "HEVC from a transport stream into MP4",
      source: { codec: "hevc", container: ".ts", bframes: 3, audio: [{ codec: "aac", late: 0, early: 0 }] },
      cut: { clips: [{ first: 10, last: 70, nudge: 0 }], container: ".mp4" },
   },
   {
      name: "An MP4 whose stated length ends where its last frame starts",
      source: { rate: "60", frames: 240, gop: 60, bframes: 3, timing: "dropped" },
      cut: { clips: [{ first: 180, last: 239, nudge: 0 }] },
   },
   {
      name: "Joined clips where the sound starts in the second one",
      source: { container: ".mkv", audio: [{ codec: "aac", late: 1.2, early: 0 }] },
      cut: {
         clips: [
            { first: 0, last: 6, nudge: 0 },
            { first: 40, last: 60, nudge: 0 },
         ],
         combined: true,
      },
   },
   {
      name: "The length of an MP4 whose last frame is also the last one stored",
      source: { codec: "hevc", container: ".mov", frames: 98, gop: 12, bframes: 3, timing: "dropped" },
      cut: { clips: [{ first: 12, last: 54, nudge: 0 }] },
   },
   {
      name: "One caption across two joined clips of a fragmented MP4",
      source: { frames: 94, gop: 48, bframes: 3, fragmented: true, subtitles: true },
      cut: {
         clips: [
            { first: 66, last: 69, nudge: 0 },
            { first: 72, last: 75, nudge: 0 },
         ],
         combined: true,
      },
   },
   {
      name: "H.264 in AVI starts with its sound",
      source: { container: ".avi", bframes: 0, audio: [{ codec: "pcm_s16le", late: 0, early: 0 }] },
      cut: {
         clips: [
            { first: 0, last: 20, nudge: 0 },
            { first: 40, last: 60, nudge: 0 },
         ],
      },
   },
   {
      name: "H.264 in AVI with reordered frames is refused",
      source: { container: ".avi", bframes: 3 },
      cut: { clips: [{ first: 15, last: 60, nudge: 0 }] },
      refused: "This AVI file does not store the order its frames are shown in, so it cannot be cut accurately.",
   },
   {
      name: "MP2 sound from a transport stream into MP4",
      source: { container: ".ts", audio: [{ codec: "mp2", late: 0, early: 0 }] },
      cut: { clips: [{ first: 30, last: 60, nudge: 0 }], container: ".mp4" },
   },
   {
      name: "One frame with a long lossless packet, before the microphone starts",
      source: {
         audio: [
            { codec: "aac", late: 1, early: 0 },
            { codec: "alac", late: 0, early: 0 },
         ],
      },
      cut: { clips: [{ first: 11, last: 12, nudge: 0 }] },
   },
   {
      name: "AC-3 from an MPEG program stream into MOV",
      source: { codec: "mpeg2video", container: ".mpg", frames: 149, gop: 48, audio: [{ codec: "ac3", late: 0, early: 0 }] },
      cut: { clips: [{ first: 76, last: 77, nudge: 0 }], container: ".mov" },
   },
   {
      name: "Dutch and German tracks into MOV",
      source: {
         audio: [
            { codec: "aac", late: 0, early: 0 },
            { codec: "aac", late: 0, early: 0 },
         ],
         subtitles: true,
      },
      cut: { clips: [{ first: 20, last: 40, nudge: 0 }], container: ".mov" },
   },
   {
      name: "HEVC with one frame between an open keyframe and the cut",
      source: { codec: "hevc", frames: 151, gop: 12, bframes: 8, openGop: true },
      cut: { clips: [{ first: 12, last: 14, nudge: 0 }] },
   },
   {
      name: "Sound of a trimmed MOV into MKV",
      source: { container: ".mov", frames: 102, gop: 48, audio: [{ codec: "aac", late: 0, early: 0 }], trim: 0.241 },
      cut: { clips: [{ first: 59, last: 67, nudge: 0 }], container: ".mkv" },
   },
   {
      name: "A lossless join onto an open keyframe is refused",
      source: { container: ".mts", frames: 240, gop: 250, bframes: 3, openGop: true, forced: [136] },
      cut: {
         clips: [
            { first: 73, last: 74, nudge: 0 },
            { first: 136, last: 137, nudge: 0 },
         ],
         combined: true,
         lossless: true,
      },
      refused:
         "This video's clips can't be joined without re-encoding. Export them as separate clips or turn off Force lossless export. No output was published.",
   },
   {
      name: "A clip to the end of a file that claims to run on after its last frame",
      source: { codec: "h264", rate: "24", frames: 62, gop: 12, bframes: 5, openGop: true, fragmented: true, trim: 0.904 },
      cut: { clips: [{ first: 49, last: 50, nudge: 0 }] },
   },
   {
      name: "Opus of a trimmed MP4 into MKV",
      source: { audio: [{ codec: "libopus", late: 0, early: 0 }], trim: 0.645 },
      cut: { clips: [{ first: 10, last: 40, nudge: 0 }], container: ".mkv" },
   },
   { name: "A tag of the app that made the file", source: { appTag: true }, cut: { clips: [{ first: 10, last: 40, nudge: 0 }] } },
   {
      name: "The whole of a trimmed MP4 whose first keyframe is hidden, into MOV",
      source: { frames: 90, gop: 60, bframes: 2, trim: 0.583 },
      cut: { clips: [{ first: 0, last: 90, nudge: 0 }], container: ".mov" },
   },
   {
      name: "The last frame of a MOV with reordered and uneven frames",
      source: { codec: "hevc", container: ".mov", rate: "24000/1001", frames: 144, gop: 30, bframes: 3, openGop: true, timing: "dropped", trim: 1.346 },
      cut: { clips: [{ first: 55, last: 118, nudge: 0 }] },
   },
   {
      name: "Sound that starts before the first frame of an MKV",
      source: { container: ".mkv", audio: [{ codec: "pcm_s16le", late: 0, early: 0 }], timing: "jitter" },
      cut: { clips: [{ first: 0, last: 20, nudge: 0 }] },
   },
   {
      name: "A packet stretched over a gap in a fragmented MP4",
      source: { fragmented: true, frames: 62, gop: 60, audio: [{ codec: "libmp3lame", late: 0.348, early: 0 }] },
      cut: { clips: [{ first: 0, last: 1, nudge: 0 }] },
   },
   {
      name: "Joined clips before and after a gap in the sound of a fragmented MP4",
      source: { codec: "vp9", rate: "7", frames: 40, gop: 12, fragmented: true, audio: [{ codec: "aac", late: 2.723, early: 0 }] },
      cut: {
         clips: [
            { first: 8, last: 9, nudge: 0 },
            { first: 36, last: 37, nudge: 0 },
         ],
         combined: true,
         container: ".mkv",
      },
   },
   {
      name: "Sound of a second clip near the start of an MKV",
      source: { container: ".mkv", audio: [{ codec: "flac", late: 0, early: 0 }], timing: "jitter" },
      cut: {
         clips: [
            { first: 0, last: 1, nudge: 0 },
            { first: 2, last: 3, nudge: 0 },
         ],
         combined: true,
      },
   },
   {
      name: "The last frame of a file that says it ends where that starts",
      source: { bframes: 3, audio: [{ codec: "aac", late: 0, early: 0 }], stop: 2.1 },
      cut: { clips: [{ first: 64, last: 65, nudge: 0 }] },
   },
   {
      name: "Up to the end of a video whose real end is hidden by its edit list",
      source: { bframes: 2, audio: [{ codec: "aac", late: 0, early: 0 }], hidden: 0.71 },
      cut: { clips: [{ first: 40, last: 69, nudge: 0 }] },
   },
   {
      name: "All of a video whose real end is hidden by its edit list, as another format",
      source: { bframes: 2, audio: [{ codec: "aac", late: 0, early: 0 }], hidden: 0.71 },
      cut: { clips: [{ first: 0, last: 69, nudge: 0 }], container: ".mkv" },
   },
   {
      name: "Without encoding, up to a hidden end that the last frames need",
      source: { bframes: 2, hidden: 0.64 },
      cut: { clips: [{ first: 40, last: 71, nudge: 0 }], lossless: true },
      refused:
         "The last frames of this video need ones that were trimmed off after them, so they cannot be cut without re-encoding. End the clip a few frames earlier or turn off Force lossless export.",
   },
   {
      name: "Up to a hidden end of a video that says it runs on past that",
      source: { rate: "48", bframes: 3, gop: 48, frames: 97, timing: "pause", origin: 0.5, hidden: 0.286 },
      cut: { clips: [{ first: 5, last: 84, nudge: 0 }] },
   },
   {
      name: "Reordered frames right after a pause, as .mkv",
      source: { bframes: 3, gop: 48, frames: 97, timing: "pause" },
      cut: { clips: [{ first: 48, last: 52, nudge: 0 }], container: ".mkv" },
   },
   {
      name: "One frame in which lossless sound starts",
      source: { rate: "120", frames: 240, audio: [{ codec: "alac", late: 0.199, early: 0 }] },
      cut: { clips: [{ first: 23, last: 24, nudge: 0 }] },
   },
   {
      name: "Every packet of the sound of many joined clips, with times in milliseconds",
      source: { container: ".mkv", frames: 240, audio: [{ codec: "aac", late: 0, early: 0 }] },
      cut: { clips: Array.from({ length: 21 }, (_, index) => ({ first: index * 11, last: index * 11 + 5, nudge: 0 })), combined: true },
   },
   ...(["aac", "libmp3lame", "flac"] as const).map((codec) => ({
      name: `Sound that starts late in a recording that hides it, as ${codec}`,
      source: { fragmented: true, audio: [{ codec, late: 1.2, early: 0 }] },
      cut: { clips: [{ first: 33, last: 80, nudge: 0 }], lossless: codec === "flac" },
   })),
   {
      name: "AC-3 from a program stream where a header is split over two packs",
      source: {
         codec: "mpeg2video",
         container: ".mpg",
         rate: "50",
         frames: 180,
         gop: 12,
         audio: [
            { codec: "ac3", late: 0.685, early: 0 },
            { codec: "ac3", late: 0, early: 0 },
         ],
      },
      cut: {
         clips: [
            { first: 127, last: 131, nudge: 0 },
            { first: 153, last: 154, nudge: 0 },
         ],
         combined: true,
      },
   },
   {
      name: "Sound that stays with the picture over many joined clips",
      source: { audio: [{ codec: "aac", late: 0, early: 0 }] },
      cut: { clips: Array.from({ length: 9 }, (_, index) => ({ first: index * 10, last: index * 10 + 7, nudge: 0 })), combined: true },
   },
];

const plain: SourceSpec = {
   codec: "h264",
   container: ".mp4",
   size: "176x144",
   rate: "30",
   frames: 90,
   gop: 30,
   bframes: 0,
   openGop: false,
   pixel: "yuv420p",
   timing: "constant",
   forced: [],
   extra: "",
   rotation: 0,
   audio: [],
   subtitles: false,
   chapters: false,
   fragmented: false,
   origin: 0,
   trim: 0,
};
await mkdir("work/found-cuts", { recursive: true });
configureTrash((path) => rm(path));
const root = await mkdtemp(resolve("work/found-cuts/run-"));
try {
   for (const { name, source, cut, refused } of found) {
      const { faults, refusal, measured } = await attempt(
         { source: { ...plain, ...source }, combined: false, lossless: false, container: "auto", audio: null, ...cut },
         1,
         { root }
      );
      assert.equal(refusal, refused, name);
      assert.deepEqual(faults, [], name);
      assert.ok(refused || measured.length, `${name} exports`);
      console.log(`PASS ${name}`);
   }
} finally {
   await rm(root, { recursive: true, force: true });
}
