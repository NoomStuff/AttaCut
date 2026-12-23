import assert from "node:assert/strict";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { runMedia, ffmpegBase } from "../media-cli.ts";
import { probeSource } from "../../src/main/media/probe.ts";
import { analyzeCut, exportCuts } from "../../src/main/media/cut.ts";
import { secondsAt } from "../../src/shared/media.ts";
import { outputExtension } from "../../src/main/media/formats.ts";
import { frameHashes, ssimScore } from "./compare.ts";

const folder = resolve("work/formats");
await mkdir(folder, { recursive: true });
interface Fixture {
   name: string;
   extension: string;
   video: string[];
   audio?: string[];
   filter?: string;
   rate?: string;
   silent?: boolean;
   /** Rewrite the finished file with an attached cover picture stream. */
   cover?: boolean;
   /** Muxer name when the extension alone does not choose it. */
   format?: string;
   /** Stream-copy the finished file from this many seconds, so its edit list starts between two frames. */
   trim?: number;
   /** Color code written over the container's own, so it disagrees with the stream. */
   containerColor?: number;
}
const fixtures: Fixture[] = [
   { name: "h264", extension: ".mp4", video: ["-c:v", "libx264", "-g", "48", "-sc_threshold", "0", "-crf", "18"] },
   { name: "h264-rgb", extension: ".mp4", video: ["-c:v", "libx264rgb", "-pix_fmt", "rgb24", "-g", "48", "-sc_threshold", "0", "-crf", "18"] },
   {
      name: "h264-smpte170m",
      extension: ".mp4",
      video: [
         "-c:v",
         "libx264",
         "-g",
         "48",
         "-sc_threshold",
         "0",
         "-crf",
         "18",
         "-color_primaries",
         "smpte170m",
         "-color_trc",
         "smpte170m",
         "-colorspace",
         "smpte170m",
      ],
   },
   { name: "h264-5994", extension: ".mp4", rate: "60000/1001", video: ["-c:v", "libx264", "-g", "120", "-sc_threshold", "0", "-crf", "18"] },
   {
      name: "h264-fragmented",
      extension: ".mp4",
      video: ["-c:v", "libx264", "-g", "48", "-sc_threshold", "0", "-crf", "18", "-movflags", "frag_keyframe+empty_moov"],
   },
   { name: "h264-silent", extension: ".mp4", silent: true, video: ["-c:v", "libx264", "-g", "48", "-sc_threshold", "0", "-crf", "18"] },
   {
      name: "h264-jitter",
      extension: ".mp4",
      filter: "settb=1/1000,setpts=N/(24*TB)+0.013*sin(N)/TB",
      video: ["-c:v", "libx264", "-enc_time_base", "1:1000", "-fps_mode", "vfr", "-g", "48", "-sc_threshold", "0", "-crf", "18"],
   },
   {
      name: "h264-10bit",
      extension: ".mkv",
      video: ["-c:v", "libx264", "-pix_fmt", "yuv420p10le", "-g", "48", "-sc_threshold", "0", "-crf", "18"],
   },
   {
      name: "h264-vfr",
      extension: ".mp4",
      filter: "select='if(lt(t,4),1,not(mod(n,2)))'",
      video: ["-c:v", "libx264", "-fps_mode", "vfr", "-g", "48", "-sc_threshold", "0", "-crf", "18"],
   },
   {
      name: "hevc-10bit",
      extension: ".mp4",
      video: [
         "-c:v",
         "libx265",
         "-pix_fmt",
         "yuv420p10le",
         "-x265-params",
         "keyint=48:min-keyint=48:scenecut=0:open-gop=0:pools=4:log-level=error",
         "-crf",
         "18",
      ],
   },
   {
      name: "hevc-jitter",
      extension: ".mkv",
      filter: "settb=1/1000,setpts=N/(24*TB)+0.013*sin(N)/TB",
      video: [
         "-c:v",
         "libx265",
         "-enc_time_base",
         "1:1000",
         "-fps_mode",
         "vfr",
         "-x265-params",
         "keyint=48:min-keyint=48:scenecut=0:open-gop=1:pools=4:log-level=error",
         "-crf",
         "18",
      ],
   },
   {
      name: "hevc-hlg",
      extension: ".mp4",
      video: [
         "-c:v",
         "libx265",
         "-pix_fmt",
         "yuv420p10le",
         "-x265-params",
         "keyint=48:min-keyint=48:scenecut=0:open-gop=0:pools=4:log-level=error:colorprim=9:transfer=18:colormatrix=9",
         "-crf",
         "18",
      ],
   },
   {
      name: "hevc-open-gop",
      extension: ".mp4",
      video: ["-c:v", "libx265", "-x265-params", "keyint=48:min-keyint=48:scenecut=0:open-gop=1:pools=4:log-level=error", "-crf", "18"],
   },
   {
      name: "hevc-hdr10",
      extension: ".mkv",
      filter: "setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc",
      video: [
         "-c:v",
         "libx265",
         "-pix_fmt",
         "yuv420p10le",
         "-color_primaries",
         "bt2020",
         "-color_trc",
         "smpte2084",
         "-colorspace",
         "bt2020nc",
         "-x265-params",
         "keyint=48:min-keyint=48:scenecut=0:open-gop=0:pools=4:log-level=error:colorprim=9:transfer=16:colormatrix=9:master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,1):max-cll=1000,400",
         "-crf",
         "18",
      ],
   },
   {
      name: "vp9",
      extension: ".webm",
      video: ["-c:v", "libvpx-vp9", "-cpu-used", "5", "-g", "48", "-crf", "25", "-b:v", "0"],
      audio: ["-c:a", "libopus"],
   },
   { name: "av1", extension: ".mp4", video: ["-c:v", "libaom-av1", "-cpu-used", "8", "-g", "48", "-crf", "25", "-b:v", "0"] },
   {
      name: "prores",
      extension: ".mov",
      video: ["-c:v", "prores_ks", "-profile:v", "2", "-pix_fmt", "yuv422p10le"],
      audio: ["-c:a", "pcm_s16le"],
   },
   { name: "mjpeg", extension: ".avi", video: ["-c:v", "mjpeg", "-q:v", "3"], audio: ["-c:a", "pcm_s16le"] },
   { name: "mpeg2", extension: ".mpg", video: ["-c:v", "mpeg2video", "-g", "12", "-bf", "2", "-q:v", "3"], audio: ["-c:a", "mp2"] },
   { name: "mpeg4", extension: ".avi", video: ["-c:v", "mpeg4", "-g", "48", "-bf", "2", "-q:v", "3"], audio: ["-c:a", "libmp3lame"] },
   { name: "wmv2", extension: ".wmv", video: ["-c:v", "wmv2", "-g", "48", "-q:v", "3"], audio: ["-c:a", "wmav2"] },
   { name: "transport", extension: ".ts", video: ["-c:v", "libx264", "-g", "48", "-sc_threshold", "0"], audio: ["-c:a", "ac3"] },
   {
      name: "h264-interlaced",
      extension: ".mts",
      filter: "tinterlace=interleave_top",
      rate: "50",
      video: ["-c:v", "libx264", "-flags", "+ilme+ildct", "-x264-params", "tff=1", "-g", "48", "-sc_threshold", "0", "-crf", "18"],
   },
   {
      name: "quicktime",
      extension: ".qt",
      format: "mov",
      video: ["-c:v", "libx264", "-g", "48", "-sc_threshold", "0", "-crf", "18"],
      audio: ["-c:a", "pcm_s16le"],
   },
   { name: "cover", extension: ".mp4", video: ["-c:v", "libx264", "-g", "48", "-sc_threshold", "0", "-crf", "18"], cover: true },
   // A copy trim, as recorders and clip sites make: the first visible frames decode from a keyframe the edit list hides.
   { name: "h264-edit", extension: ".mp4", video: ["-c:v", "libx264", "-g", "48", "-sc_threshold", "0", "-crf", "18"], trim: 0.31 },
   // A QuickTime timecode track holds one sample for the whole file.
   {
      name: "quicktime-timecode",
      extension: ".mov",
      video: ["-c:v", "libx264", "-g", "48", "-sc_threshold", "0", "-crf", "18", "-timecode", "01:00:00:00"],
   },
   { name: "mp4-timecode", extension: ".mp4", video: ["-c:v", "libx264", "-g", "48", "-sc_threshold", "0", "-crf", "18", "-timecode", "01:00:00:00"] },
   // The container and the stream name different colors, so encoded frames must match the copied ones beside them.
   {
      name: "h264-color-conflict",
      extension: ".mp4",
      filter: "setparams=color_primaries=smpte170m:color_trc=smpte170m:colorspace=smpte170m",
      video: ["-c:v", "libx264", "-g", "48", "-sc_threshold", "0", "-crf", "18"],
      containerColor: 1,
   },
];
const selected = process.env["ATTACUT_FORMATS"]?.split(",");
const outcomes: { name: string; passed: boolean; details: string; source?: string; output?: string }[] = [];
interface Frame {
   time: number;
   hash: string;
}
async function frames(path: string): Promise<Frame[]> {
   const text = await runMedia("ffmpeg", [
      "-v",
      "error",
      "-fflags",
      "+genpts",
      "-noautorotate",
      "-i",
      path,
      "-map",
      "0:v:0",
      "-an",
      "-fps_mode",
      "passthrough",
      "-f",
      "framemd5",
      "-",
   ]);
   const data: { format: { start_time?: string }; frames: { best_effort_timestamp_time: string }[] } = JSON.parse(
      await runMedia("ffprobe", [
         "-v",
         "error",
         "-fflags",
         "+genpts",
         "-select_streams",
         "v:0",
         "-show_frames",
         "-show_entries",
         "format=start_time:frame=best_effort_timestamp_time",
         "-of",
         "json",
         path,
      ])
   );
   const hashes = frameHashes(text);
   assert.equal(hashes.length, data.frames.length);
   assert.ok(
      data.frames.every((frame) => Number.isFinite(Number(frame.best_effort_timestamp_time))),
      "Every reference frame needs a usable timestamp"
   );
   return data.frames.map((frame, index) => ({
      time: Number(frame.best_effort_timestamp_time) - Number(data.format.start_time || 0),
      hash: hashes[index]!,
   }));
}
for (const fixture of fixtures.filter((item) => !selected || selected.includes(item.name))) {
   try {
      const path = join(folder, fixture.name + fixture.extension);
      // Always regenerate: recipes and tool builds must never reuse stale media.
      {
         await runMedia("ffmpeg", [
            ...ffmpegBase,
            "-f",
            "lavfi",
            "-i",
            `testsrc2=size=320x180:rate=${fixture.rate ?? "24"}:duration=10`,
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=523:sample_rate=48000:duration=10",
            "-map",
            "0:v",
            ...(fixture.silent ? [] : ["-map", "1:a"]),
            ...(fixture.filter ? ["-vf", fixture.filter] : []),
            ...fixture.video,
            ...(fixture.audio ?? ["-c:a", "aac"]),
            ...(fixture.format ? ["-f", fixture.format] : []),
            path,
         ]);
         if (fixture.cover) {
            const picture = join(folder, `${fixture.name}-picture.mjpg`);
            await runMedia("ffmpeg", [...ffmpegBase, "-f", "lavfi", "-i", `testsrc2=size=320x180:duration=0.1`, "-frames:v", "1", "-c:v", "mjpeg", picture]);
            const withCover = join(folder, `${fixture.name}-cover${fixture.extension}`);
            await runMedia("ffmpeg", [
               ...ffmpegBase,
               "-i",
               path,
               "-i",
               picture,
               "-map",
               "0",
               "-map",
               "1:v",
               "-c",
               "copy",
               "-disposition:v:1",
               "attached_pic",
               withCover,
            ]);
            await rm(path);
            await rename(withCover, path);
         }
         if (fixture.containerColor !== undefined) {
            const bytes = await readFile(path);
            const color = bytes.indexOf("colrnclx") + 8;
            assert.ok(color > 8, "The fixture needs a color box");
            for (const offset of [0, 2, 4]) bytes.writeUInt16BE(fixture.containerColor, color + offset);
            await writeFile(path, bytes);
         }
         if (fixture.trim !== undefined) {
            const trimmed = join(folder, `${fixture.name}-trimmed${fixture.extension}`);
            await runMedia("ffmpeg", [...ffmpegBase, "-ss", String(fixture.trim), "-i", path, "-map", "0", "-c", "copy", trimmed]);
            await rm(path);
            await rename(trimmed, path);
         }
      }
      const source = await probeSource(path);
      if (fixture.name === "hevc-hdr10") {
         assert.equal(source.streams[0]!.colorTransfer, "smpte2084");
         assert.equal(source.streams[0]!.maxCll, "1000,400");
         assert.ok(source.streams[0]!.masterDisplay);
      }
      if (fixture.name === "h264-interlaced") assert.equal(source.streams[0]!.fieldOrder, "tt", "interlaced fixture field order");
      // An encoder without high bit depth quietly converts to 8-bit, which would skip what these fixtures test.
      if (/10bit|hlg|hdr10/.test(fixture.name)) assert.match(source.streams[0]!.pixelFormat ?? "", /10/, "high bit depth fixture");
      const original = await frames(path);
      let detail = "";
      for (const [start, end] of [
         [1.25, 8.75],
         [0, 5.5],
         [2.2, 3.3],
         [1.25, source.duration],
      ]) {
         const analysis = await analyzeCut(source, { id: "test", color: 0, start: start!, end: end! });
         assert.notEqual(analysis.method, "unsupported", analysis.message);
         const destination = join(folder, `${fixture.name}-${start}-${end}-cut${outputExtension(source)}`);
         await rm(destination, { force: true });
         await exportCuts(source, [analysis], destination);
         await runMedia("ffmpeg", ["-v", "error", "-xerror", "-i", destination, "-map", "0:v", "-map", "0:a?", "-f", "null", "-"]);
         const output = await probeSource(destination);
         const actual = await frames(destination);
         const audioTimes: { streams: { codec_type: string; start_time?: string }[] } = JSON.parse(
            await runMedia("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,start_time", "-of", "json", destination])
         );
         for (const audio of audioTimes.streams.filter((stream) => stream.codec_type === "audio"))
            assert.ok(Number(audio.start_time || 0) >= -0.04 && Number(audio.start_time || 0) < 0.09, `audio start ${audio.start_time}`);
         const reference = original.filter((frame) => frame.time >= analysis.clip.start - 0.002 && frame.time < analysis.clip.end - 0.002);
         assert.equal(actual.length, reference.length, "frame count");
         let copies = 0;
         reference.forEach((frame, index) => {
            assert.ok(
               Math.abs(actual[index]!.time - (frame.time - analysis.clip.start)) < 0.006,
               `timestamp at frame ${index}: ${actual[index]!.time} != ${frame.time - analysis.clip.start}`
            );
            if (
               analysis.spans.some(
                  (span) => !span.encode && frame.time >= secondsAt(source.clock, span.start) - 0.002 && frame.time < secondsAt(source.clock, span.end) - 0.002
               )
            ) {
               assert.equal(actual[index]!.hash, frame.hash, `copied frame ${index}`);
               copies++;
            }
         });
         assert.equal(output.streams.filter((stream) => stream.type === "audio").length, source.streams.filter((stream) => stream.type === "audio").length);
         assert.equal(
            output.streams.filter((stream) => stream.type === "subtitle").length,
            source.streams.filter((stream) => stream.type === "subtitle").length,
            "subtitle streams"
         );
         assert.equal(
            output.streams.filter((stream) => stream.type === "data").length,
            source.streams.filter((stream) => stream.type === "data").length,
            "data streams"
         );
         assert.equal(
            output.streams.filter((stream) => stream.attachedPicture).length,
            source.streams.filter((stream) => stream.attachedPicture).length,
            "cover art"
         );
         assert.equal(output.streams[0]!.pixelFormat, source.streams[0]!.pixelFormat, "pixel format");
         for (const key of ["colorTransfer", "colorPrimaries", "colorSpace", "colorRange", "rotation", "masterDisplay", "maxCll"] as const) {
            const value = source.streams[0]![key];
            if (value && value !== "unknown") assert.equal(output.streams[0]![key], value, key);
         }
         for (const boundaryIndex of [0, reference.length - 1]) {
            const originalIndex = original.indexOf(reference[boundaryIndex]!);
            const qualityPath = `work/formats/${fixture.name}-quality.txt`;
            const quality = await ssimScore({
               inputs: ["-v", "error", "-noautorotate", "-i", path, "-noautorotate", "-i", destination],
               filter: `[0:v]trim=start_frame=${originalIndex}:end_frame=${originalIndex + 1},setpts=PTS-STARTPTS[a];[1:v]trim=start_frame=${boundaryIndex}:end_frame=${boundaryIndex + 1},setpts=PTS-STARTPTS[b];[a][b]ssim=stats_file=${qualityPath}`,
               statsPath: qualityPath,
            });
            assert.ok(quality > 0.94, `boundary frame ${boundaryIndex} SSIM ${quality}`);
         }
         detail += `${actual.length} frames/${copies} copied; `;
      }
      outcomes.push({
         name: fixture.name,
         passed: true,
         details: detail,
         source: path,
         output: join(folder, `${fixture.name}-1.25-8.75-cut${outputExtension(source)}`),
      });
      console.log("PASS", fixture.name, detail);
   } catch (error) {
      const details = error instanceof Error ? error.message : String(error);
      outcomes.push({ name: fixture.name, passed: false, details });
      console.log("FAIL", fixture.name, details.slice(0, 1800));
   }
}
await writeFile(join(folder, "results.json"), JSON.stringify(outcomes, null, 2));
assert.ok(outcomes.length && outcomes.every((item) => item.passed), "Some format checks failed. See work/formats/results.json.");
