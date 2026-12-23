import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { ffmpegBase, runMedia } from "../media-cli.ts";
import type { ProbedSource } from "../../src/main/media/probe";
import { frameAt, probeSource, sourceEnd } from "../../src/main/media/probe";
import type { CutAnalysis } from "../../src/main/media/cut";
import { analyzeCut, exportCuts } from "../../src/main/media/cut";
import { verifyCut } from "../../src/main/media/verify";
import { mediaCore } from "../../src/main/media/core";

/** A copied clip from the source's start to `end` seconds, checking the frames shown at the given times. */
async function frameCut(source: ProbedSource, end: number, copied: number[], encoded: number[] = []): Promise<CutAnalysis> {
   const frames = async (times: number[]) => Promise.all(times.map((time) => frameAt(source, time)));
   const stop = Math.min(sourceEnd(source), Math.round((end * source.clock.den) / source.clock.num));
   const [first, second] = await frames([0, 1 / 30]);
   return {
      execution: "trim",
      clip: { id: "check", color: 0, start: 0, end },
      range: { start: 0, end: stop },
      spans: [],
      method: "copy",
      encodedSeconds: 0,
      message: "",
      frameDuration: Math.max(1, second! - first!),
      checks: { copied: await frames(copied), encoded: await frames(encoded) },
   };
}
const verify = async (source: ProbedSource, output: string, cut: CutAnalysis) => verifyCut(mediaCore, source, [cut], output, {});

const folder = await mkdtemp(resolve("work/verification-"));
try {
   const original = join(folder, "original.mp4");
   const changed = join(folder, "changed.mp4");
   const short = join(folder, "short.mp4");
   for (const [path, input, duration] of [
      [original, "testsrc2=size=64x64:rate=30", "14"],
      [changed, "color=black:size=64x64:rate=30", "14"],
   ] as const)
      await runMedia("ffmpeg", [
         ...ffmpegBase,
         "-f",
         "lavfi",
         "-i",
         input,
         "-t",
         duration,
         "-c:v",
         "libx264",
         "-preset",
         "ultrafast",
         "-pix_fmt",
         "yuv420p",
         path,
      ]);
   await runMedia("ffmpeg", [...ffmpegBase, "-i", original, "-t", "0.1", "-c", "copy", short]);
   const source = await probeSource(original);
   await verify(source, original, await frameCut(source, source.duration, [0, 1, 13], [0, 1, 13]));
   await assert.rejects(verify(source, changed, await frameCut(source, source.duration, [1])), /damage the frames after it/);
   await assert.rejects(verify(source, changed, await frameCut(source, source.duration, [], [1])), /encoded boundary/);
   // A good early frame must never conceal a missing later frame.
   await assert.rejects(verify(source, short, await frameCut(source, 0.1, [], [0, 1])), /encoded boundary/);
   const rgbPaths = [join(folder, "rgb.mp4"), join(folder, "rgb-changed.mp4")];
   for (const [index, path] of rgbPaths.entries())
      await runMedia("ffmpeg", [
         ...ffmpegBase,
         "-f",
         "lavfi",
         "-i",
         `nullsrc=s=64x64:r=30,format=gbrp,geq=r=${128 + index}:g=128:b=128`,
         "-t",
         "0.1",
         "-c:v",
         "libx264rgb",
         "-crf",
         "0",
         "-preset",
         "ultrafast",
         path,
      ]);
   const rgb = await probeSource(rgbPaths[0]!);
   // SSIM must not hide a one-level RGB change from the exact copy check.
   await assert.rejects(verify(rgb, rgbPaths[1]!, await frameCut(rgb, rgb.duration, [0], [0])), /damage the frames after it/);
   await verify(rgb, rgbPaths[0]!, await frameCut(rgb, rgb.duration, [0], [0]));
   const parts = [join(folder, "wide.webm"), join(folder, "tall.webm")];
   for (const [index, size] of ["96x64", "64x96"].entries())
      await runMedia("ffmpeg", [...ffmpegBase, "-f", "lavfi", "-i", `testsrc2=size=${size}:rate=10:duration=1`, "-c:v", "libvpx", "-g", "1", parts[index]!]);
   const list = join(folder, "sizes.ffconcat");
   await writeFile(list, `ffconcat version 1.0\n${parts.map((part) => `file '${part.replaceAll("'", "'\\''")}'\nduration 1\n`).join("")}`);
   const resizing = join(folder, "resizing.webm");
   await runMedia("ffmpeg", [...ffmpegBase, "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", resizing]);
   const resizingSource = await probeSource(resizing);
   await verify(resizingSource, resizing, await frameCut(resizingSource, resizingSource.duration, [0.2, 1.2, 1.8]));
   const resizingCut = join(folder, "resizing-cut.webm");
   await exportCuts(resizingSource, [await analyzeCut(resizingSource, { id: "sizes", color: 0, start: 0.2, end: 1.8 })], resizingCut);
   await runMedia("ffmpeg", ["-v", "error", "-xerror", "-i", resizingCut, "-f", "null", "-"]);
   console.log("PASS copied cuts retain changing video dimensions without resetting frame checks");
   console.log("Frame verification passed: identical copies, changed copied frames, failed quality checks, missing frames.");
} finally {
   await rm(folder, { recursive: true, force: true });
}
