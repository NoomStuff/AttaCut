import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { resolve } from "node:path";
import { ExportService } from "../../src/main/exports.ts";
import type { PlanRequest } from "../../src/shared/types.ts";
import { frameIndex, probeSource } from "../../src/main/media/probe.ts";
import { secondsAt } from "../../src/shared/media.ts";
import type { ProbedSource } from "../../src/main/media/probe.ts";
import { ffmpegBase, runMedia } from "../media-cli.ts";
import { verifyCut } from "../../src/main/media/verify.ts";
import { analyzeCut } from "../../src/main/media/cut.ts";
import { mediaCore } from "../../src/main/media/core.ts";

// Export options from the export panel's Format field and Advanced section, on real media.
const directory = await mkdtemp(resolve("work/output-options-"));
const service = new ExportService(() => {});
type Request = Omit<PlanRequest, "sourceId" | "directory">;
async function exported(source: ProbedSource, request: Request): Promise<string[]> {
   const plan = await service.plan(source, { ...request, sourceId: source.id, directory });
   const unsupported = plan.items.find((item) => item.method === "unsupported");
   assert.equal(unsupported, undefined, unsupported?.message ?? "");
   service.start(plan.id, { overwrite: true, mediaChanges: true, substantialEncoding: true });
   await service.waitForIdle();
   for (const item of service.current!.items) assert.equal(item.status, "completed", item.error ?? "");
   return plan.items.map((item) => item.outputPath);
}
const clip = (id: string, start: number, end: number) => ({ name: id, clip: { id, color: 0, start, end } });

const tracks = await probeSource(resolve("work/details/multiple-tracks.mkv"));
const attachment = tracks.streams.find((stream) => stream.type === "attachment")!.index;

// A container that cannot hold a track names it instead of dropping it.
const refused = await service.inspect(tracks, { sourceId: tracks.id, items: [clip("mp4", 1.25, 8.75)], container: ".mp4" });
assert.equal(refused[0]!.method, "unsupported");
assert.match(refused[0]!.message, /MP4 cannot store attachments/);
const [path] = await exported(tracks, { items: [clip("to-mp4", 1.25, 8.75)], container: ".mp4", excludedStreams: [attachment] });
assert.ok(path!.endsWith(".mp4"));
const output = await probeSource(path!);
assert.deepEqual(
   output.streams.filter((stream) => !stream.chapterTrack).map((stream) => stream.type),
   ["video", "audio", "audio", "audio", "audio", "subtitle"]
);
assert.equal(output.streams.find((stream) => stream.type === "subtitle")!.codec, "mov_text");
console.log("PASS another container converts subtitles, refuses attachments and leaves out turned off tracks");

const timecoded = await probeSource(resolve("work/formats/mp4-timecode.mp4"));
const timecode = timecoded.streams.find((stream) => stream.timecodeTrack)!.index;
const tagged = resolve(directory, "timecode-tag.mkv");
await runMedia("ffmpeg", [...ffmpegBase, "-i", timecoded.path, "-map", "0:v", "-map", "0:a", "-c", "copy", tagged]);
const timecodeCases: [string, ProbedSource, Partial<Request>, boolean][] = [
   ["timecode-off", timecoded, { excludedStreams: [timecode] }, false],
   ["timecode-mov", timecoded, { container: ".mov" }, true],
   ["timecode-tag", await probeSource(tagged), { container: ".mp4" }, true],
];
for (const [name, source, options, kept] of timecodeCases) {
   const [cut] = await exported(source, { items: [clip(name, 1.25, 8.75)], ...options });
   assert.equal(
      (await probeSource(cut!)).streams.some((stream) => stream.timecodeTrack),
      kept,
      name
   );
}
console.log("PASS timecode survives in MP4 and MOV and can be turned off");

const fixture = await probeSource(resolve("work/fixture.mp4"));
const chapterTitles = async (path: string) =>
   (JSON.parse(await runMedia("ffprobe", ["-v", "error", "-show_chapters", "-of", "json", path])) as { chapters: { tags: { title: string } }[] }).chapters.map(
      (chapter) => chapter.tags.title
   );
const [chaptered] = await exported(fixture, {
   mode: "combined",
   name: "chaptered",
   clipChapters: true,
   items: [clip("Clip 1", 1, 3), clip("Clip 2", 3, 6), clip("Clip 3", 9, 12)],
});
assert.deepEqual(await chapterTitles(chaptered!), ["Clip 1", "Clip 2", "Clip 3"]);
console.log("PASS combined exports carry one chapter per clip");

// Force lossless never encodes, moves cuts to copyable points and proves every packet is the source's.
const keyframes = Array.from((await frameIndex(fixture)).keys, (ticks) => secondsAt(fixture.clock, ticks));
const [report] = await service.inspect(fixture, { sourceId: fixture.id, items: [clip("lossless", 1.3, 7.7)], lossless: true });
assert.equal(report!.encodedSeconds, 0);
assert.equal(report!.method, "copy");
assert.ok(
   keyframes.some((time) => Math.abs(time - report!.clip.start) < 0.0005),
   "A lossless cut starts on a keyframe"
);
assert.ok(report!.clip.start <= 1.3 && report!.clip.end >= 7.7 - 0.0005, "A lossless cut keeps every selected frame");
// The second clip's keyframe before it falls inside the first clip, so both become one piece instead of losing footage.
const neighbours = await service.inspect(fixture, {
   sourceId: fixture.id,
   mode: "combined",
   items: [clip("a", 1.3, 4.2), clip("b", 4.6, 9), clip("c", 13, 15)],
   lossless: true,
});
assert.deepEqual(
   neighbours.map((part) => part.method),
   ["copy", "copy"]
);
assert.ok(neighbours[0]!.clip.start <= 1.3 && neighbours[0]!.clip.end >= 9 - 0.0005, "Joined lossless clips keep every selected frame");
assert.ok(neighbours[1]!.clip.start <= 13 && neighbours[1]!.clip.start > neighbours[0]!.clip.end, "Clips with a keyframe between them stay apart");
const [joinedClips] = await exported(fixture, {
   mode: "combined",
   name: "lossless-neighbours",
   clipChapters: true,
   items: [clip("a", 1.3, 4.2), clip("b", 4.6, 9), clip("c", 13, 15)],
   lossless: true,
});
assert.deepEqual(await chapterTitles(joinedClips!), ["a", "b", "c"]);
for (const [input, container] of [
   ["work/formats/transport.ts", ".mp4"],
   ["work/formats/hevc-open-gop.mp4", ".mkv"],
] as const) {
   const media = await probeSource(resolve(input));
   await exported(media, { items: [clip(`lossless-${media.name}`, 1.25, Math.min(media.duration, 8.75))], lossless: true, container });
}
await exported(tracks, { mode: "combined", name: "lossless-tracks", items: [clip("a", 1.25, 4), clip("b", 6, 8.75)], lossless: true });
console.log("PASS force lossless copies packets across containers and lossless audio");

const [converted] = await service.inspect(tracks, {
   sourceId: tracks.id,
   items: [clip("lossless-mp4", 1.25, 8.75)],
   lossless: true,
   container: ".mp4",
   excludedStreams: [attachment],
});
assert.equal(converted!.method, "unsupported");
assert.match(converted!.message, /convert the subtitles/);
const [boundary] = await exported(fixture, { items: [clip("boundary-encoded", 1.3, 7.7)] });
const boundaryCut = await analyzeCut(fixture, { id: "boundary-encoded", color: 0, start: 1.3, end: 7.7 });
assert.equal(boundaryCut.method, "boundary");
await assert.rejects(verifyCut(mediaCore, fixture, [boundaryCut], boundary!, { lossless: true }), /not fully lossless/);
console.log("PASS force lossless refuses subtitle conversion and rejects an output with re-encoded frames");
