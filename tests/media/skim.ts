import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { mediaCore } from "../../src/main/media/core.ts";
import { frameIndex, probeSource } from "../../src/main/media/probe.ts";
import { ffmpegBase, runMedia } from "../media-cli.ts";

const folder = await mkdtemp(resolve("work/skim-media-"));
const frames = 50;
/** Each frame is this much brighter than the last, so its brightness names it. */
const step = 4;
const gray = join(folder, "gray.mkv");
await runMedia("ffmpeg", [
   ...ffmpegBase,
   "-f",
   "lavfi",
   "-i",
   `color=c=black:size=128x72:rate=25,format=yuv420p,geq=lum=16+${step}*N:cb=128:cr=128`,
   "-frames:v",
   String(frames),
   "-c:v",
   "ffv1",
   gray,
]);

interface Skimmed {
   ticks: number[];
   key: boolean[];
   data: Buffer;
}

for (const extension of ["mp4", "mkv", "ts"]) {
   const path = join(folder, `skim.${extension}`);
   await runMedia("ffmpeg", [
      ...ffmpegBase,
      "-i",
      gray,
      "-c:v",
      "libx264",
      "-qp",
      "10",
      "-g",
      "12",
      "-sc_threshold",
      "0",
      "-bf",
      "3",
      "-x264-params",
      "open-gop=0:weightp=0",
      path,
   ]);
   const source = await probeSource(path);
   const index = await frameIndex(source);
   const times = Array.from(index.frames);
   const keys = Array.from(index.keys);
   assert.equal(times.length, frames);
   assert.ok(keys.length > 2);

   const skim = async (wanted: number[], options: { mode: "copy" | "encode"; exact?: boolean }): Promise<Skimmed> => {
      const result: Skimmed = { ticks: [], key: [], data: Buffer.alloc(0) };
      await mediaCore.call(
         "skim",
         { path, stream: source.primaryVideoIndex, times: wanted.map((time) => time + source.clock.origin), maxHeight: 1080, ...options },
         {
            onChunk: ({ meta, data }) => {
               for (const [pts, , key] of meta["packets"] as [number, number, number, number][]) {
                  result.ticks.push(pts - source.clock.origin);
                  result.key.push(key === 1);
               }
               result.data = Buffer.concat([result.data, data]);
            },
         }
      );
      assert.ok(result.key.every(Boolean), `${extension}: every picture decodes alone`);
      return result;
   };
   /** The frame number each encoded picture shows. */
   const shown = async ({ data }: Skimmed): Promise<number[]> => {
      const encoded = join(folder, "pictures.h264");
      const raw = join(folder, "pictures.gray");
      await writeFile(encoded, data);
      await runMedia("ffmpeg", [...ffmpegBase, "-f", "h264", "-i", encoded, "-fps_mode", "passthrough", "-vf", "extractplanes=y", "-f", "rawvideo", raw]);
      const pixels = await readFile(raw);
      const size = 128 * 72;
      return Array.from({ length: pixels.length / size }, (_, picture) => {
         const mean = pixels.subarray(picture * size, (picture + 1) * size).reduce((sum, value) => sum + value, 0) / size;
         return Math.round((mean - 16) / step);
      });
   };

   // Out of order, the way the timeline fills in.
   const picks = [30, 5, 41, 17, 0, 49];
   const keyBefore = picks.map((pick) => keys.findLast((key) => key <= times[pick]!)!);
   const copied = await skim(
      picks.map((pick) => times[pick]!),
      { mode: "copy" }
   );
   assert.deepEqual(copied.ticks, keyBefore, `${extension}: stored keyframes`);
   const small = await skim(
      picks.map((pick) => times[pick]!),
      { mode: "encode" }
   );
   assert.deepEqual(small.ticks, keyBefore, `${extension}: encoded keyframes`);
   assert.deepEqual(
      await shown(small),
      keyBefore.map((key) => times.indexOf(key)),
      `${extension}: encoded keyframes show their own picture`
   );
   const exact = await skim(
      picks.map((pick) => times[pick]!),
      { mode: "encode", exact: true }
   );
   assert.deepEqual(
      exact.ticks,
      picks.map((pick) => times[pick]!),
      `${extension}: exact frames`
   );
   assert.deepEqual(await shown(exact), picks, `${extension}: exact frames show their own picture`);
   console.log(`PASS ${extension}: ${picks.length} pictures as stored keyframes, encoded keyframes and exact frames`);
}
