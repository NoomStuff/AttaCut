import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { analyzeCut, exportCuts } from "../../src/main/media/cut.ts";
import { frameIndex, probeSource } from "../../src/main/media/probe.ts";
import { ffmpegBase, runMedia } from "../media-cli.ts";
import { frameHashes } from "./compare.ts";

/**
 * Open keyframes decode on their own but keep counting from the pictures before them. After encoded frames
 * that count can run backwards, which made decoders drop or swap frames.
 */
const x264 = (params: string) => ["-c:v", "libx264", "-preset", "veryfast", "-x264-params", `open-gop=1:scenecut=0:${params}`];
const sources = [
   { name: "h264-pyramid.mp4", video: x264("keyint=60:bframes=5:b-pyramid=normal:ref=4") },
   { name: "h264-references.mkv", video: x264("keyint=48:bframes=3:ref=16") },
   { name: "h264-interlaced.mp4", video: x264("keyint=30:bframes=3:interlaced=1:tff=1") },
   { name: "h264-one-b-frame.ts", video: x264("keyint=30:bframes=1:ref=2:slices=3:cabac=0") },
   { name: "hevc.mp4", video: ["-c:v", "libx265", "-preset", "veryfast", "-x265-params", "keyint=48:scenecut=0:open-gop=1:pools=2:log-level=error"] },
];
const singles = [
   // Ends in encoded frames right after a copied keyframe, so checking it seeks back past them.
   [0.1, 6.64],
   [1.4, 5.1],
   [3.3, 5.3],
   [5.3, 7.9],
];
const joined = [
   [0.5, 3.63],
   [4.7, 8.6],
];

const folder = resolve("work/open-keyframes");
await mkdir(folder, { recursive: true });
const hashes = async (path: string) =>
   frameHashes(
      await runMedia("ffmpeg", [
         ...["-v", "error", "-reinit_filter", "0", "-i", path, "-map", "0:v:0", "-fps_mode", "passthrough"],
         ...["-enc_time_base", "demux", "-f", "framemd5", "-"],
      ])
   );

await Promise.all(
   sources.map(async ({ name, video }) => {
      const path = join(folder, name);
      await runMedia("ffmpeg", [
         ...ffmpegBase,
         ...["-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=10", "-f", "lavfi", "-i", "sine=duration=10"],
         ...[...video, "-c:a", "aac", path],
      ]);
      const source = await probeSource(path);
      const original = await hashes(path);
      const { frames } = await frameIndex(source);
      for (const ranges of [...singles.map((range) => [range]), joined]) {
         const label = `${name} ${ranges.map((range) => range.join("-")).join(" + ")}`;
         const cuts = await Promise.all(
            ranges.map(([start, end]) => analyzeCut(source, { id: "test", color: 0, start: start!, end: end! }, undefined, { combined: ranges.length > 1 }))
         );
         assert.ok(
            cuts.every((cut) => cut.spans.some((span) => span.encode) && cut.spans.some((span) => !span.encode)),
            `${label} joins encoded and copied frames`
         );
         const output = join(folder, `cut-${name}${source.exportExtension}`);
         await rm(output, { force: true });
         await exportCuts(source, cuts, output);
         const actual = await hashes(output);
         let position = 0;
         for (const { range, spans } of cuts)
            for (const [index, time] of frames.entries()) {
               if (time < range.start || time >= range.end) continue;
               if (spans.some((span) => !span.encode && time >= span.start && time < span.end))
                  assert.equal(actual[position], original[index], `${label}: output frame ${position} is source frame ${index}`);
               position++;
            }
         assert.equal(actual.length, position, `${label} keeps every frame`);
      }
   })
);
console.log(`PASS ${sources.length} sources with open keyframes keep every copied frame`);
