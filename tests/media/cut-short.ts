import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ffmpegBase, runMedia } from "../media-cli.ts";
import { analyzeCut, exportCuts } from "../../src/main/media/cut.ts";
import { frameIndex, probeSource } from "../../src/main/media/probe.ts";
import { frameHashes } from "./compare.ts";

/** A download that stopped halfway keeps the header of the whole video. Only what arrived may be offered, and all of that must export. */
const folder = resolve("work/cut-short");
await rm(folder, { recursive: true, force: true });
await mkdir(folder, { recursive: true });
const whole = join(folder, "whole.mp4");
await runMedia("ffmpeg", [
   ...ffmpegBase,
   ...["-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=10", "-f", "lavfi", "-i", "sine=f=440:r=48000:d=10"],
   ...["-c:v", "libx264", "-preset", "veryfast", "-bf", "3", "-g", "60", "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart", whole],
]);
assert.equal((await probeSource(whole)).statedDuration, undefined, "A complete video is not called incomplete");

const pictures = async (path: string) => frameHashes(await runMedia("ffmpeg", [...ffmpegBase, "-i", path, "-map", "0:v:0", "-f", "framemd5", "-"]));
const bytes = await readFile(whole);
const original = await pictures(whole);
for (const share of [0.3, 0.55, 0.9]) {
   const path = join(folder, `arrived-${share * 100}.mp4`);
   await writeFile(path, bytes.subarray(0, Math.round(bytes.length * share)));
   const source = await probeSource(path);
   assert.ok(source.statedDuration && Math.abs(source.statedDuration - 10) < 0.1, "The full length is known");
   assert.ok(source.duration > 1 && source.duration < 10, `Offers only what arrived, not ${source.duration}`);
   const { frames } = await frameIndex(source);
   for (const [name, start, end] of [
      ["whole", 0, source.duration],
      ["part", 0.5, source.duration - 0.4],
   ] as const) {
      const output = join(folder, `${name}-${share * 100}.mp4`);
      const clip = { id: name, start, end, color: 0 };
      await exportCuts(source, [await analyzeCut(source, clip)], output);
      const exported = await pictures(output);
      const exact = await probeSource(output);
      assert.equal(exact.statedDuration, undefined, "The export is a complete file");
      if (name === "whole") {
         assert.equal(exported.length, frames.length, "Every frame that arrived is exported");
         assert.deepEqual(exported.slice(0, 30), original.slice(0, 30), "The frames are the original's");
      } else assert.ok(Math.abs(exported.length - (end - start) * 30) <= 1, "The clip keeps its length");
   }
}
// Nothing but the header arrived, so there is no video to open.
const header = join(folder, "header.mp4");
await writeFile(header, bytes.subarray(0, bytes.indexOf("mdat") + 8));
await assert.rejects(probeSource(header), /no usable video duration|not a video/);
console.log("Cut-short downloads: only what arrived is offered, and it exports in full");
