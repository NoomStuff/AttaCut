import assert from "node:assert/strict";
import { mkdir, open, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ffmpegBase, runMedia } from "../media-cli.ts";
import { analyzeCut, exportCuts } from "../../src/main/media/cut.ts";
import { probeSource } from "../../src/main/media/probe.ts";
import { frameHashes } from "./compare.ts";

/** Large MP4 exports leave room for the header instead of moving the whole file for it, and still work when that room is too small. */
const folder = resolve("work/header-space");
await rm(folder, { recursive: true, force: true });
await mkdir(folder, { recursive: true });

async function boxes(path: string): Promise<{ type: string; size: number }[]> {
   const file = await open(path);
   const end = (await file.stat()).size;
   const found: { type: string; size: number }[] = [];
   const head = Buffer.alloc(16);
   for (let at = 0; at < end; at += found.at(-1)!.size) {
      await file.read(head, 0, 16, at);
      const size = head.readUInt32BE(0);
      found.push({ type: head.toString("latin1", 4, 8), size: size === 1 ? Number(head.readBigUInt64BE(8)) : size || end - at });
   }
   await file.close();
   return found;
}
const pictures = async (path: string) => frameHashes(await runMedia("ffmpeg", [...ffmpegBase, "-i", path, "-map", "0:v:0", "-f", "framemd5", "-"]));

const plain = join(folder, "plain.mp4");
await runMedia("ffmpeg", [
   ...[...ffmpegBase, "-f", "lavfi", "-i", "nullsrc=s=1280x720:r=30:d=3,geq=random(1)*255:128:128", "-f", "lavfi", "-i", "sine=r=48000:d=3"],
   ...["-c:v", "libx264", "-preset", "ultrafast", "-qp", "8", "-g", "15", "-pix_fmt", "yuv420p", "-c:a", "aac", plain],
]);
const tags = join(folder, "tags.txt");
await writeFile(tags, `;FFMETADATA1\ncomment=${"long ".repeat(80000)}\n`);
const tagged = join(folder, "tagged.mp4");
await runMedia("ffmpeg", [...ffmpegBase, "-i", plain, "-i", tags, "-map", "0", "-map_metadata", "1", "-c", "copy", tagged]);
const original = await pictures(plain);

for (const [path, room] of [
   [plain, true],
   [tagged, false],
] as const) {
   const source = await probeSource(path);
   const output = join(folder, `cut-${room}.mp4`);
   await exportCuts(source, [await analyzeCut(source, { id: "a", start: 0.5, end: 3, color: 0 })], output);
   const layout = await boxes(output);
   const place = (type: string) => layout.findIndex((box) => box.type === type);
   assert.ok(place("moov") > 0 && place("moov") < place("mdat"), "The header comes first");
   const free = layout.filter((box) => box.type === "free").reduce((sum, box) => sum + box.size, 0);
   assert.equal(free > 1000, room, `Leaves ${free} bytes free`);
   assert.ok(free < (await stat(output)).size / 100, "Free space stays under 1%");
   assert.deepEqual(await pictures(output), original.slice(15), "Every frame is the source's");
   if (!room) assert.equal((await probeSource(output)).formatTags["comment"]?.length, source.formatTags["comment"]?.length, "The long comment is kept");
}
await rm(folder, { recursive: true, force: true });
console.log("Large MP4 exports: the header comes first without moving the file, and a header that does not fit still exports");
