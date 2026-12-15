import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import { resolve, join } from "node:path";
import { primaryVideo } from "../../src/shared/types";
import { runMedia, ffmpegBase } from "../media-cli.ts";
import { probeSource } from "../../src/main/media/probe";
import { analyzeCut, exportCuts } from "../../src/main/media/cut";
import { verifyCut } from "../../src/main/media/verify";
import { mediaCore } from "../../src/main/media/core";

const folder = resolve("work/aspect-ratios");
await mkdir(folder, { recursive: true });
for (const [codec, encoder, size] of [["h264", "libx264", "160x120"]] as const) {
   for (const sar of ["1:1", "4:3"]) {
      const containerOnly = codec === "h264" && size === "160x120";
      const raw = join(folder, "encoded.mp4");
      await runMedia("ffmpeg", [
         ...ffmpegBase,
         "-f",
         "lavfi",
         "-i",
         `testsrc2=size=${size}:rate=25:duration=6`,
         "-vf",
         `setsar=${containerOnly ? "0" : sar.replace(":", "/")}`,
         "-c:v",
         encoder,
         "-g",
         "50",
         raw,
      ]);
      const path = join(folder, "container-only.mp4");
      await runMedia("ffmpeg", [...ffmpegBase, "-i", raw, "-c", "copy", ...(containerOnly ? ["-aspect", sar === "1:1" ? "4:3" : "16:9"] : []), path]);
      const source = await probeSource(path);
      assert.equal(primaryVideo(source)!.sampleAspectRatio, sar);
      for (const extension of ["mp4"]) {
         const cuts = [];
         for (const [index, start, end] of [
            [0, 0, 4],
            [1, 0, 4.32],
            [2, 0.32, 4.32],
         ] as const) {
            const cut = await analyzeCut(source, { id: String(index), color: 0, start, end });
            assert.equal(cut.method, index === 0 ? "copy" : "boundary");
            const output = join(folder, `trim-${sar.replace(":", "-")}-${index}.${extension}`);
            await rm(output, { force: true });
            await exportCuts(source, [cut], output);
            assert.equal(primaryVideo(await probeSource(output))!.sampleAspectRatio, sar);
            cuts.push(cut);
         }
         const combined = join(folder, `combined-${sar.replace(":", "-")}.${extension}`);
         await rm(combined, { force: true });
         await exportCuts(source, [cuts[0]!, cuts[2]!], combined);
         assert.equal(primaryVideo(await probeSource(combined))!.sampleAspectRatio, sar);
      }
      const distorted = join(folder, "distorted.mp4");
      await runMedia("ffmpeg", [...ffmpegBase, "-i", path, "-c", "copy", "-aspect", "2:1", distorted]);
      const whole = await analyzeCut(source, { id: "whole", color: 0, start: 0, end: source.duration });
      await assert.rejects(verifyCut(mediaCore, source, [whole], distorted, {}), /changed video pixel proportions/);
   }
}
console.log("PASS container-only square and non-square pixel proportions, copied and encoded boundaries, combined exports, and rejection of distorted output");
