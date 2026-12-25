import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { runMedia, ffmpegBase } from "../media-cli.ts";
import { probeSource } from "../../src/main/media/probe.ts";
import { extractWaveform } from "../../src/main/media/waveform.ts";
import { mediaCore } from "../../src/main/media/core.ts";
import type { ProbedSource } from "../../src/main/media/probe.ts";
import { SourceSession } from "../../src/main/source-session.ts";
import { extractScrubPcm } from "../../src/main/media/scrub-audio.ts";

const folder = await mkdtemp(resolve("work/waveform-media-"));
// MOV keeps sample-exact timestamps. Matroska rounds them to milliseconds, which moves a seek by up to half a bucket.
const path = join(folder, "tracks.mov");
await runMedia("ffmpeg", [
   ...ffmpegBase,
   "-f",
   "lavfi",
   "-i",
   "testsrc2=size=128x72:rate=30:duration=5",
   "-f",
   "lavfi",
   "-i",
   "anullsrc=r=48000:cl=stereo:d=5",
   "-f",
   "lavfi",
   "-i",
   "aevalsrc=if(between(t\\,2\\,3)\\,0.5*sin(2*PI*440*t)\\,0):s=48000:d=5",
   "-itsoffset",
   "1",
   "-f",
   "lavfi",
   "-i",
   "sine=frequency=660:sample_rate=48000:duration=4",
   "-map",
   "0:v",
   "-map",
   "1:a",
   "-map",
   "2:a",
   "-map",
   "3:a",
   "-c:v",
   "libx264",
   "-preset",
   "ultrafast",
   "-c:a",
   "pcm_s16le",
   path,
]);
const source = await probeSource(path);
let caches = 0;
/** The whole waveform through a fresh cache folder, so every call decodes. */
async function peaksOf(source: ProbedSource, tracks: number[]) {
   const peaks = new Uint8Array(Math.ceil(source.duration * 1000) * 3);
   let done = 0;
   const result = await extractWaveform(
      source,
      tracks,
      undefined,
      (chunk) => {
         if (!chunk.priority) {
            assert.equal(chunk.offset, done);
            done += chunk.peaks.length / 3;
         }
         peaks.set(chunk.peaks, chunk.offset * 3);
      },
      join(folder, `cache-${caches++}`)
   );
   assert.ok(result);
   assert.equal(result.buckets, Math.ceil(source.duration * result.rate));
   assert.equal(done, result.buckets);
   return peaks;
}
/** Peaks for one-millisecond buckets [first, last), the part of a waveform one engine worker seeks to and decodes. */
async function rangePeaks(source: ProbedSource, tracks: number[], first: number, last: number) {
   const peaks = new Uint8Array((last - first) * 3);
   let offset = first;
   const result = await mediaCore.call<{ buckets: number }>(
      "waveform",
      { path: source.path, tracks, rate: 1000, first, last },
      {
         onChunk: ({ meta, data }) => {
            assert.equal((meta as { offset: number }).offset, offset, "Range peaks retain their source position");
            peaks.set(data, (offset - first) * 3);
            offset += data.length / 3;
         },
      }
   );
   assert.equal(result.buckets, last - first);
   assert.equal(offset, last);
   return peaks;
}
const silence = await peaksOf(source, [1]);
// Just past a whole millisecond, FFmpeg's sample-exact trim ends a bucket short of the rounded-up length.
await peaksOf({ ...source, duration: 5.000008 }, [1]);
assert.ok(silence.every((value) => value === 0));
const tone = await peaksOf(source, [2]);
assert.ok(
   tone.subarray(500 * 3, 1500 * 3).every((value) => value === 0),
   "Silence before the burst retains its position"
);
assert.ok(tone[2500 * 3 + 2]! > 140, "The burst remains at 2.5 seconds");
assert.ok(tone.subarray(3500 * 3, 4500 * 3).every((value) => value === 0));
const delayed = await peaksOf(source, [3]);
assert.ok(
   delayed.subarray(0, 900 * 3).every((value) => value === 0),
   "Delayed audio must not move to zero"
);
assert.ok(delayed[1500 * 3 + 2]! > 40);
const mixed = await peaksOf(source, [1, 2]);
assert.ok(mixed[2500 * 3 + 2]! < tone[2500 * 3 + 2]! && mixed[2500 * 3 + 2]! > 70);
const averageCore = (peaks: Uint8Array) =>
   Array.from({ length: 100 }, (_, index) => peaks[(2400 + index) * 3 + 2]!).reduce((sum, value) => sum + value, 0) / 100;
const originalDelayedMix = await peaksOf(source, [2, 3]);
for (const [tracks, reference] of [
   [[2], tone],
   [[3], delayed],
   [[2, 3], originalDelayedMix],
] as const) {
   for (const range of [
      { from: 0.5, to: 1.5 },
      { from: 2.25, to: 2.75 },
   ]) {
      const from = Math.round(range.from * 1000);
      const to = Math.round(range.to * 1000);
      const region = await rangePeaks(source, [...tracks], from, to);
      // Seeking restarts the resampler. Its initial settling samples do not describe
      // the interior, which must agree with the full timestamp-aligned scan.
      const expected = reference.subarray((from + 10) * 3, (to - 10) * 3);
      const actual = region.subarray(10 * 3, region.length - 10 * 3);
      assert.equal(actual.length, expected.length);
      const errors = Array.from(actual, (value, i) => Math.abs(value - expected[i]!));
      // Restarting a resampler can change a one-millisecond bucket's extrema by a
      // few display levels. Timing and overall energy must remain consistent.
      assert.ok(
         Math.max(...errors) <= 6 && errors.reduce((a, b) => a + b, 0) / errors.length < 1,
         `Range interiors match full scan: tracks ${tracks}, range ${JSON.stringify(range)}, max ${Math.max(...errors)}`
      );
   }
}
assert.ok(
   originalDelayedMix.subarray(0, 900 * 3).every((value) => value === 0),
   "Mixing does not move delayed audio to zero"
);
const session = new SourceSession(join(folder, "session-waveforms"));
const active = await session.open(path);
const sessionMix = new Uint8Array(originalDelayedMix.length);
const sessionResult = await session.startWaveform(active.id, "mix", [2, 3], (chunk) => sessionMix.set(chunk.peaks, chunk.offset * 3));
assert.equal(sessionResult?.buckets, originalDelayedMix.length / 3);
assert.ok(Math.abs(averageCore(originalDelayedMix) - averageCore(sessionMix)) < 5, "The session waveform has the same delayed mix gain");
for (const tracks of [[3], [1, 3]]) {
   const pcm = await extractScrubPcm(source, tracks);
   assert.ok(pcm);
   const view = new Int16Array(pcm.pcm);
   assert.ok(
      view.subarray(0, pcm.sampleRate * pcm.channels * 0.9).every((value) => value === 0),
      "Scrub audio preserves delayed input silence"
   );
   assert.ok(
      view.subarray(pcm.sampleRate * pcm.channels * 1.4, pcm.sampleRate * pcm.channels * 1.6).some((value) => Math.abs(value) > 100),
      "Scrubbing retains delayed audio at its source time"
   );
   const sought = await extractScrubPcm(source, tracks, undefined, 2);
   assert.ok(sought && sought.pcm.byteLength === sought.sampleRate * sought.channels * 2 * 3);
   assert.ok(
      new Int16Array(sought.pcm).subarray(100, 1000).some((value) => Math.abs(value) > 100),
      "A cold chunk starts at the requested source time"
   );
}
session.dispose();

// Cold scrub reads and range waveform reads must agree with the full scan,
// including codec delay and recordings whose container starts at a nonzero timestamp.
for (const codec of ["aac", "libopus"]) {
   const burstPath = join(folder, `bursts-${codec}.mkv`);
   await runMedia("ffmpeg", [
      ...ffmpegBase,
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=128x72:rate=30:duration=12",
      "-f",
      "lavfi",
      "-i",
      "aevalsrc=if(between(t\\,5.25\\,5.35)+between(t\\,10.25\\,10.35)\\,0.5*sin(2*PI*440*t)\\,0):s=48000:d=12",
      "-map",
      "0:v",
      "-map",
      "1:a",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-c:a",
      codec,
      "-output_ts_offset",
      "7",
      burstPath,
   ]);
   const burstSource = await probeSource(burstPath);
   assert.ok(burstSource.startOffset > 6.9);
   const full = await peaksOf(burstSource, [1]);
   for (const start of [5, 10]) {
      const pcm = await extractScrubPcm(burstSource, [1], undefined, start);
      assert.ok(pcm);
      const firstSample = new Int16Array(pcm.pcm).findIndex((value) => Math.abs(value) > 1000);
      assert.ok(firstSample >= 0);
      const scrubOnset = pcm.start + Math.floor(firstSample / pcm.channels) / pcm.sampleRate;
      const firstBucket = Array.from({ length: 1000 }, (_, i) => full[(start * 1000 + i) * 3 + 2]!).findIndex((value) => value > 40);
      assert.ok(firstBucket >= 0);
      const waveformOnset = start + firstBucket / 1000;
      assert.ok(Math.abs(waveformOnset - (start + 0.25)) < 0.004, `${codec} waveform retains the burst's source time`);
      assert.ok(Math.abs(waveformOnset - scrubOnset) < 0.004, `${codec} scrub and waveform onsets agree across cold chunk boundaries`);
      const priority = await rangePeaks(burstSource, [1], start * 1000, (start + 1) * 1000);
      const priorityOnset = Array.from({ length: priority.length / 3 }, (_, i) => priority[i * 3 + 2]!).findIndex((value) => value > 40);
      assert.ok(priorityOnset >= 0 && Math.abs(priorityOnset - firstBucket) <= 3, `${codec} range and full scan burst positions agree`);
   }
}
const controller = new AbortController();
await assert.rejects(
   extractWaveform(source, [2], controller.signal, () => controller.abort(), join(folder, "cancelled")),
   /Cancel|abort/i
);
// Matroska lists only pictures as seek points. Sound late in a long recording must be found through those, not by reading up to it.
const long = join(folder, "long.mkv");
await runMedia("ffmpeg", [
   ...ffmpegBase,
   "-f",
   "lavfi",
   "-i",
   "testsrc2=size=160x90:rate=15:duration=120,noise=alls=80:allf=t",
   "-f",
   "lavfi",
   "-i",
   "aevalsrc=if(between(t\\,100\\,101)\\,0.5*sin(2*PI*440*t)\\,0):s=48000:d=120",
   "-c:v",
   "libx264",
   "-preset",
   "ultrafast",
   "-qp",
   "12",
   "-g",
   "15",
   "-c:a",
   "aac",
   long,
]);
const recording = await probeSource(long);
/** Bytes this process's engine has read, where the system counts them. */
const bytesRead = async () => {
   const children = await readFile(`/proc/${process.pid}/task/${process.pid}/children`, "utf8").catch(() => "");
   let total = 0;
   for (const child of children.split(" ").filter(Boolean)) total += Number(/rchar: (\d+)/.exec(await readFile(`/proc/${child}/io`, "utf8"))![1]);
   return total;
};
const before = await bytesRead();
const late = (await extractScrubPcm(recording, [1], undefined, 97))!;
const read = (await bytesRead()) - before;
const heard = new Int16Array(late.pcm).findIndex((sample) => Math.abs(sample) > 1000) / late.channels / late.sampleRate;
assert.ok(Math.abs(heard - 3) < 0.03, `sound at 100 s came out at ${97 + heard} s`);
assert.ok(read < recording.size / 3, `reading 5 s of sound took ${read} of ${recording.size} bytes`);
console.log(
   "Waveform media checks passed: silence, sample-trimmed end, burst timing, delayed track, mix, session waveform, cold scrub and range alignment, cancellation, late sound in Matroska."
);
