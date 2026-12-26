import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { ffmpegBase, runMedia } from "../media-cli.ts";
import { configureIndexCache, frameIndex, probeSource } from "../../src/main/media/probe.ts";
import { ExportService } from "../../src/main/exports.ts";
import { verifyCut } from "../../src/main/media/verify.ts";
import { analyzeCut } from "../../src/main/media/cut.ts";
import { mediaCore } from "../../src/main/media/core.ts";

const directory = await mkdtemp(resolve("work/architecture-test-"));
// Identical pictures defeat SSIM as a timing check. Dropping one frame must still fail.
const staticPath = join(directory, "static.mp4");
const missingFrame = join(directory, "missing-frame.mp4");
await runMedia("ffmpeg", [...ffmpegBase, "-f", "lavfi", "-i", "color=size=64x64:rate=30", "-t", "2", "-c:v", "libx264", "-preset", "ultrafast", staticPath]);
await runMedia("ffmpeg", [...ffmpegBase, "-i", staticPath, "-frames:v", "59", "-c", "copy", missingFrame]);
const staticSource = await probeSource(staticPath);
const wholeStatic = await analyzeCut(staticSource, { id: "static", color: 0, start: 0, end: staticSource.duration });
assert.equal(wholeStatic.frameCount, 60);
await assert.rejects(verifyCut(mediaCore, staticSource, [wholeStatic], missingFrame, {}), /frame count/);
const path = join(directory, "two-video.mkv");
await runMedia("ffmpeg", [...ffmpegBase, "-i", resolve("work/fixture.mp4"), "-map", "0:v:0", "-map", "0:v:0", "-map", "0:a:0", "-t", "2", "-c", "copy", path]);
const source = await probeSource(path);
const service = new ExportService(() => {});
const plan = await service.plan(source, {
   sourceId: source.id,
   directory,
   audioTracks: [],
   items: [{ name: "muted", clip: { id: "x", color: 0, start: 0, end: source.duration } }],
});
service.start(plan.id);
await service.waitForIdle();
assert.equal(service.current?.items[0]?.status, "completed", service.current?.items[0]?.error ?? "");
const output = await probeSource(plan.items[0]!.outputPath);
assert.deepEqual(
   output.streams.map((stream) => stream.type),
   ["video", "video"]
);
// Selecting one audio track forces a full-source TS remux to MKV. The plan says
// its data track is omitted, and the mux must follow that plan instead of failing.
const dataPath = join(directory, "telemetry.bin");
await writeFile(dataPath, Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
const transportPath = join(directory, "telemetry.ts");
await runMedia("ffmpeg", [
   ...ffmpegBase,
   "-i",
   resolve("work/fixture.mp4"),
   "-f",
   "data",
   "-i",
   dataPath,
   "-map",
   "0:v:0",
   "-map",
   "0:a",
   "-map",
   "1:0",
   "-t",
   "2",
   "-c",
   "copy",
   transportPath,
]);
const transport = await probeSource(transportPath);
assert.ok(transport.streams.some((stream) => stream.type === "data"));
const selectedTrack = transport.streams.find((stream) => stream.type === "audio")!.index;
const telemetryPlan = await service.plan(transport, {
   sourceId: transport.id,
   directory,
   audioTracks: [selectedTrack],
   items: [{ name: "without-telemetry", clip: { id: "t", color: 0, start: 0, end: transport.duration } }],
});
assert.throws(() => service.start(telemetryPlan.id), /Confirm the changes/);
service.start(telemetryPlan.id, { mediaChanges: true });
await service.waitForIdle();
assert.equal(service.current?.items[0]?.status, "completed", service.current?.items[0]?.error ?? "");
const telemetryOutput = await probeSource(telemetryPlan.items[0]!.outputPath);
assert.equal(telemetryOutput.streams.filter((stream) => stream.type === "audio").length, 1);
assert.equal(telemetryOutput.streams.filter((stream) => stream.type === "data").length, 0);
// MP4 can carry gpmd telemetry. Check the payload bytes, not just the stream count.
const gpmdPath = join(directory, "gpmd.mp4");
await runMedia("ffmpeg", [...ffmpegBase, "-i", transportPath, "-map", "0", "-c", "copy", "-tag:d:0", "gpmd", gpmdPath]);
const gpmd = await probeSource(gpmdPath);
const gpmdPlan = await service.plan(gpmd, {
   sourceId: gpmd.id,
   directory,
   items: [{ name: "gpmd-cut", clip: { id: "g", color: 0, start: 0, end: Math.min(1.5, gpmd.duration - 0.1) } }],
});
service.start(gpmdPlan.id);
await service.waitForIdle();
assert.equal(service.current?.items[0]?.status, "completed", service.current?.items[0]?.error ?? "");
const sourceData = join(directory, "gpmd-source.bin");
const outputData = join(directory, "gpmd-output.bin");
for (const [input, extracted] of [
   [gpmdPath, sourceData],
   [gpmdPlan.items[0]!.outputPath, outputData],
])
   await runMedia("ffmpeg", [...ffmpegBase, "-i", input!, "-map", "0:d:0", "-c", "copy", "-f", "data", extracted!]);
assert.deepEqual(await readFile(outputData), await readFile(sourceData));
const partial = await service.plan(source, { sourceId: source.id, directory, items: [{ name: "partial", clip: { id: "y", color: 0, start: 0.5, end: 1.5 } }] });
assert.equal(partial.items[0]!.method, "unsupported");
console.log("PASS whole-source multi-video preservation, selected-audio mux plans and telemetry payload preservation");
// Transport streams and Matroska are read from end to end, so their index is stored. A damaged one must be read again, never trusted.
const matroskaPath = join(directory, "recording.mkv");
await runMedia("ffmpeg", [...ffmpegBase, "-i", resolve("work/fixture.mp4"), "-map", "0:v:0", "-t", "2", "-c", "copy", matroskaPath]);
const damages: ((stored: Buffer) => Buffer)[] = [(stored) => stored, (stored) => stored.subarray(0, 100), (stored) => Buffer.alloc(stored.length)];
for (const path of [transportPath, matroskaPath]) {
   const read = async () => frameIndex(await probeSource(path));
   const scanned = await read();
   for (const [index, damage] of damages.entries()) {
      const cache = join(directory, `indexes${extname(path)}-${index}`);
      configureIndexCache(cache);
      // A new engine has no frame list in memory, so it has to scan or open the stored one.
      mediaCore.stop();
      assert.deepEqual(await read(), scanned);
      const stored = async () => (await readdir(cache).catch(() => [])).filter((name) => name.endsWith(".index"));
      while (!(await stored()).length) await setTimeout(20);
      const file = join(cache, (await stored())[0]!);
      await writeFile(file, damage(await readFile(file)));
      mediaCore.stop();
      let trusted = false;
      await mediaCore.call("index", { path, stored: file }, { onChunk: ({ meta }) => (trusted = !(meta as { scanned: boolean }).scanned) });
      assert.equal(trusted, index === 0, `${extname(path)} list with damage ${index}`);
      assert.deepEqual(await read(), scanned);
   }
}
console.log("PASS stored frame index matches a fresh scan and survives damage");
