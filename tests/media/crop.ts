import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import sharp from "sharp";
import { sameCrop, fitCrop } from "../../src/shared/crop.ts";
import type { Crop } from "../../src/shared/editing.ts";
import { audioStreams, primaryVideo } from "../../src/shared/types.ts";
import { analyzeCut, exportCuts } from "../../src/main/media/cut.ts";
import { mediaCore } from "../../src/main/media/core.ts";
import { exportFrame } from "../../src/main/media/frame.ts";
import { probeSource } from "../../src/main/media/probe.ts";
import { verifyCut } from "../../src/main/media/verify.ts";
import { ffmpegBase, runMedia } from "../media-cli.ts";

const folder = resolve("work/crop");
await rm(folder, { recursive: true, force: true });
await mkdir(folder, { recursive: true });

const video = ["-map", "0:v:0", "-fps_mode", "passthrough"];
/** One hash per decoded frame, so a single wrong pixel shows. */
async function frames(path: string, filter: string): Promise<string[]> {
   const text = await runMedia("ffmpeg", ["-v", "error", "-copyts", "-noautorotate", "-i", path, ...video, "-vf", filter, "-f", "framemd5", "-"]);
   return text
      .split("\n")
      .filter((line) => line && !line.startsWith("#"))
      .map((line) => line.split(",").at(-1)!.trim());
}
/** The lowest similarity of any frame. */
async function worstFrame(source: string, output: string, filter: string): Promise<number> {
   const graph = `[0:v:0]${filter},settb=1,setpts=N[a];[1:v:0]settb=1,setpts=N[b];[a][b]ssim=stats_file=-`;
   const text = await runMedia("ffmpeg", [
      "-v",
      "error",
      "-copyts",
      "-noautorotate",
      "-i",
      source,
      "-noautorotate",
      "-i",
      output,
      "-lavfi",
      graph,
      "-f",
      "null",
      "-",
   ]);
   const scores = [...text.matchAll(/All:([\d.]+)/g)].map((match) => Number(match[1]));
   assert.ok(scores.length, "No frames were compared");
   return Math.min(...scores);
}

const picture = "testsrc2=size=";
const sound = ["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=4"];
async function make(name: string, size: string, encoder: string[], container: string[] = []): Promise<string> {
   const path = join(folder, name);
   const audio = name.endsWith(".webm") ? "libopus" : "aac";
   const encoded = [...ffmpegBase, "-f", "lavfi", "-i", `${picture}${size}:rate=30:duration=4`, ...sound, ...encoder, "-g", "45", "-c:a", audio];
   await runMedia("ffmpeg", [...encoded, "-metadata", "title=Meme", ...container, path]);
   return path;
}
const x264 = ["-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p"];
const hdr =
   "colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,1):max-cll=1000,400";
const x265 = (params: string) => ["-c:v", "libx265", "-preset", "ultrafast", "-pix_fmt", "yuv420p10le", "-x265-params", `log-level=error:pools=4:${params}`];

const upright = await make("phone-upright.mp4", "640x360", x265(hdr), ["-tag:v", "hvc1"]);
const rotated = join(folder, "phone.mov");
await runMedia("ffmpeg", [...ffmpegBase, "-display_rotation", "90", "-i", upright, "-map", "0", "-c", "copy", rotated]);

const cases: { path: string; crop: Crop; lossless: boolean }[] = [
   // Stored as 1088 rows with 8 hidden, which a new window has to add to.
   { path: await make("full-hd.mp4", "1920x1080", x264), crop: { x: 0, y: 140, width: 1920, height: 800 }, lossless: true },
   { path: rotated, crop: { x: 86, y: 34, width: 402, height: 250 }, lossless: true },
   { path: await make("stream.ts", "640x480", x264), crop: { x: 18, y: 58, width: 582, height: 366 }, lossless: true },
   { path: await make("pixels.mkv", "720x576", [...x264, "-vf", "setsar=64/45"]), crop: { x: 10, y: 72, width: 698, height: 432 }, lossless: true },
   { path: await make("interlaced.mp4", "720x576", [...x264, "-flags", "+ildct+ilme"]), crop: { x: 6, y: 72, width: 700, height: 432 }, lossless: true },
   {
      path: await make("odd.webm", "322x182", ["-vf", "scale=321:181", "-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8"]),
      crop: { x: 20, y: 22, width: 301, height: 159 },
      lossless: false,
   },
];
for (const { path, crop, lossless: headers } of cases) {
   const name = path.split("/").at(-1)!.split("\\").at(-1)!;
   const source = await probeSource(path);
   const stream = primaryVideo(source)!;
   assert.ok(sameCrop(fitCrop(stream, crop), crop), `${name}: the crop sits on the color grid`);
   const area = `crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}:exact=1`;
   const extension = source.exportExtension;
   for (const lossless of headers ? [false, true] : [false]) {
      const intent = { crop, lossless, extension };
      const whole = { id: "whole", color: 0, start: 0, end: source.duration };
      const cut = (start: number, end: number) => ({ id: `${start}`, color: 0, start, end });
      const exports = {
         whole: [await analyzeCut(source, whole, undefined, intent)],
         trimmed: [await analyzeCut(source, cut(0.7, 2.9), undefined, intent)],
         joined: [
            await analyzeCut(source, cut(0.3, 1.2), undefined, { ...intent, combined: true }),
            await analyzeCut(source, cut(3.1, 3.8), undefined, { ...intent, combined: true }),
         ],
      };
      for (const [kind, cuts] of Object.entries(exports)) {
         const label = `${name} ${kind} ${lossless ? "lossless" : "encoded"}`;
         for (const item of cuts) assert.notEqual(item.method, "unsupported", `${label}: ${item.message}`);
         assert.equal(
            cuts.some((item) => item.encodedSeconds > 0),
            !lossless
         );
         const output = join(folder, `${name}-${kind}-${lossless}${extension}`);
         await exportCuts(source, cuts, output, { crop, lossless });
         const result = await probeSource(output);
         const actual = primaryVideo(result)!;
         assert.deepEqual([actual.width, actual.height, actual.rotation], [crop.width, crop.height, stream.rotation], label);
         for (const key of ["codec", "pixelFormat", "colorTransfer", "colorPrimaries", "colorSpace", "colorRange", "masterDisplay", "maxCll"] as const)
            assert.equal(actual[key], stream[key], `${label} keeps ${key}`);
         assert.equal(audioStreams(result).length, 1, label);
         assert.equal(result.formatTags["title"], source.formatTags["title"], label);
         const ranges = cuts.map((item) => `between(t,${item.clip.start + source.startOffset - 0.002},${item.clip.end + source.startOffset - 0.002})`);
         const filter = `select='${ranges.join("+")}',${area}`;
         if (lossless) assert.deepEqual(await frames(output, "null"), await frames(path, filter), `${label} shows the source's own pixels`);
         else {
            const score = await worstFrame(path, output, filter);
            assert.ok(score > 0.97, `${label} matches every frame, worst ${score}`);
         }
      }
   }
   const still = await exportFrame(source, { sourceId: source.id, time: 1, directory: folder, name: `${name}-still`, format: "png", quality: 100, crop });
   const turned = Math.abs(stream.rotation) === 90;
   const { width, height } = await sharp(still).metadata();
   assert.deepEqual([width, height], turned ? [crop.height, crop.width] : [crop.width, crop.height], `${name} still`);
   console.log(`PASS cropped ${name}: whole, trimmed, joined and still${headers ? ", encoded and in the headers" : ""}`);
}

const hd = await probeSource(cases[0]!.path);
const whole = { id: "whole", color: 0, start: 0, end: hd.duration };
const { crop } = cases[0]!;
const cropped = join(folder, "full-hd.mp4-whole-false.mp4");
const plan = await analyzeCut(hd, whole, undefined, { crop });
await assert.rejects(verifyCut(mediaCore, hd, [plan], cropped, {}), /changed the video format/);
// The test pattern's flat bars look alike from most places, so grain tells them apart.
const grain = await probeSource(await make("grain.mp4", "640x360", [...x264, "-crf", "14", "-vf", "noise=alls=40:allf=t"]));
const place = { x: 0, y: 40, width: 640, height: 280 };
const grainPlan = await analyzeCut(grain, { ...whole, end: grain.duration }, undefined, { crop: place });
const grainOutput = join(folder, "grain-cropped.mp4");
await exportCuts(grain, [grainPlan], grainOutput, { crop: place });
await assert.rejects(verifyCut(mediaCore, grain, [grainPlan], grainOutput, { crop: { ...place, y: 44 } }), /did not match the selected source frame/);
const webm = await probeSource(cases.at(-1)!.path);
const refused = await analyzeCut(webm, { ...whole, end: webm.duration }, undefined, { crop: cases.at(-1)!.crop, lossless: true });
assert.match(refused.message, /VP9 video can't be cropped without re-encoding/);
assert.equal((await analyzeCut(hd, whole, undefined, { crop: { ...crop, y: 141 } })).method, "unsupported");
assert.equal((await analyzeCut(hd, whole)).execution, "file-copy");
// The rectangle fits the second, larger picture too, but would cut something else out of it.
const parts = await Promise.all(["640x360", "1280x720"].map((size, index) => make(`part-${index}.ts`, size, x264)));
const growing = join(folder, "growing.ts");
await runMedia("ffmpeg", [...ffmpegBase, "-i", `concat:${parts.join("|")}`, "-map", "0", "-c", "copy", growing]);
const grows = await probeSource(growing);
for (const lossless of [false, true]) {
   const cut = await analyzeCut(grows, { ...whole, end: grows.duration }, undefined, { crop: place, lossless });
   await assert.rejects(exportCuts(grows, [cut], join(folder, `growing-${lossless}.mkv`), { crop: place, lossless }), /changes size partway/);
}
console.log("PASS the export check wants the cropped size and place, and codecs without a window are refused");
