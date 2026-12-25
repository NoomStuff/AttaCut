import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { localMediaEnv } from "../../../scripts/provision-media.ts";
import { mediaCore } from "../../../src/main/media/core.ts";
import { configureTrash } from "../../../src/main/media/publish.ts";
import { randomClips, randomOptions, smallerCases } from "./cases.ts";
import type { Case } from "./cases.ts";
import { attempt, openSource } from "./attempt.ts";
import type { Opened, Setting } from "./attempt.ts";
import { details, pictureSize } from "./decode.ts";
import { Random } from "./random.ts";
import { randomSource } from "./source.ts";

const help = `Exports random cuts through the app's export code and compares every frame and packet with the source.

  bun run test:random [--seed 1] [--cases 200] [--minutes 5] [--jobs 2]
  bun run test:random --case '<json a failure printed>' [--keep]
  bun run test:random --folder <recordings> [--files 20]

  --seed      Number of the first case. The same number is always the same case.
  --cases     Cases to run. Every 4 share a source file.
  --minutes   Stop starting new cases after this long.
  --jobs      Cases that run side by side.
  --only      Only sources whose description contains this text, such as hevc or .ts
  --folder    Cut copies of a varied sample of real recordings instead of generated files. The folder is only read.
  --hardware  Also decode H.264 and HEVC with the GPU (VAAPI).
  --keep      Leave the files of a --case run in work/random-cuts.
  --no-shrink Report failures as they are.`;
const { values: flags } = parseArgs({
   options: {
      seed: { type: "string", default: "1" },
      cases: { type: "string", default: "200" },
      minutes: { type: "string", default: "5" },
      jobs: { type: "string", default: "2" },
      files: { type: "string", default: "20" },
      only: { type: "string" },
      case: { type: "string" },
      folder: { type: "string" },
      hardware: { type: "boolean", default: false },
      keep: { type: "boolean", default: false },
      "no-shrink": { type: "boolean", default: false },
      help: { type: "boolean", default: false },
   },
});
if (flags.help) {
   console.log(help);
   process.exit();
}
Object.assign(process.env, await localMediaEnv());
await mkdir("work/random-cuts", { recursive: true });
const root = await mkdtemp(resolve("work/random-cuts/run-"));
configureTrash((path) => rm(path));
const setting: Setting = { root, hardware: flags.hardware, keep: flags.keep };

const casesPerSource = 4;
/** Attempts a failure gets to become smaller. */
const shrinkLimit = 80;

async function shrink(value: Case, kind: string, seed: number): Promise<Case> {
   let smallest = value;
   let left = shrinkLimit;
   for (let improved = true; improved && left > 0;) {
      improved = false;
      for (const candidate of smallerCases(smallest)) {
         if (left-- <= 0) break;
         const { faults } = await attempt(candidate, seed, setting);
         if (!faults.some((fault) => fault.kind === kind)) continue;
         smallest = candidate;
         improved = true;
         break;
      }
   }
   return smallest;
}

const totals = { cases: 0, exports: 0, frames: 0, encoded: 0, seconds: 0, worst: Infinity };
const refusals = new Map<string, number>();
const failures = new Map<string, { count: number; seed: number; message: string; value: Case }>();
const covered = new Map<string, number>();
const count = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + 1);

async function record(value: Case, seed: number, opened: Opened): Promise<void> {
   const outcome = await attempt(value, seed, setting, opened);
   totals.cases++;
   if (outcome.refusal) count(refusals, outcome.refusal);
   for (const measured of outcome.measured) {
      totals.exports++;
      totals.frames += measured.frames;
      totals.encoded += measured.encoded;
      totals.seconds += measured.seconds;
      totals.worst = Math.min(totals.worst, measured.worst);
   }
   const { video } = opened.reference;
   count(covered, `${video.codec_name} ${/\.\w+$/.exec(opened.path)![0]}`);
   for (const fault of outcome.faults) {
      const known = failures.get(fault.kind);
      if (known) {
         known.count++;
         continue;
      }
      const failure = { count: 1, seed, message: fault.message, value };
      failures.set(fault.kind, failure);
      console.log(`FAIL case ${seed}, ${fault.kind}: ${fault.message}`);
      if (!flags["no-shrink"]) failure.value = await shrink(value, fault.kind, seed);
      console.log(`SMALLEST case ${seed}, ${fault.kind}: --case '${JSON.stringify(failure.value)}'`);
   }
}

const first = Number(flags.seed);
const wanted = Number(flags.cases);
const deadline = performance.now() + Number(flags.minutes) * 60_000;
const started = performance.now();

/** Copies of recordings that differ in codec, container, pixel format and tracks. */
async function* sampleFolder(folder: string, random: Random): AsyncGenerator<string> {
   const names = (await readdir(folder)).filter((name) => /\.(mp4|mkv|mov|webm|ts|m2ts|flv|avi|m4v)$/i.test(name));
   for (let index = names.length - 1; index > 0; index--) {
      const other = random.between(0, index);
      [names[index], names[other]] = [names[other]!, names[index]!];
   }
   const seen = new Map<string, number>();
   const later: string[] = [];
   const small = async (path: string): Promise<string | null> => {
      if ((await stat(path)).size > 60e6) return null;
      const info = await details(path).catch(() => null);
      const video = info?.streams.find((stream) => stream.codec_type === "video" && !stream.disposition["attached_pic"]);
      if (!info || !video) return null;
      const [num, den] = String(video["avg_frame_rate"]).split("/").map(Number);
      try {
         const bytes = pictureSize(video) * Number(info.format.duration) * (num! / den!);
         if (!(bytes > 0 && bytes < 1.5e9)) return null;
      } catch {
         return null;
      }
      return [
         ...info.streams.map((stream) => stream.codec_name),
         ...[video.pix_fmt, video["has_b_frames"], video["color_transfer"], /\.\w+$/.exec(path)![0], video["r_frame_rate"] === video["avg_frame_rate"]],
      ].join(" ");
   };
   const copy = async (path: string) => {
      const target = join(root, `real-${random.between(0, 1e9)}${/\.\w+$/.exec(path)![0].toLowerCase()}`);
      await copyFile(path, target);
      return target;
   };
   for (const name of names.slice(0, 600)) {
      const kind = await small(join(folder, name));
      if (!kind) continue;
      const times = seen.get(kind) ?? 0;
      seen.set(kind, times + 1);
      if (times) later.push(name);
      else yield await copy(join(folder, name));
   }
   for (const name of later) yield await copy(join(folder, name));
}

try {
   if (flags.case) {
      const value = JSON.parse(flags.case) as Case;
      const outcome = await attempt(value, first, setting);
      for (const fault of outcome.faults) console.log(`FAIL ${fault.kind}: ${fault.message}`);
      if (outcome.refusal) console.log(`Refused: ${outcome.refusal}`);
      console.log(outcome.faults.length ? "" : "PASS", JSON.stringify(outcome.measured));
      if (outcome.faults.length) process.exitCode = 1;
   } else {
      let next = 0;
      const group = async (source: Case["source"], from: number) => {
         let opened: Opened;
         try {
            opened = await openSource(source, setting);
         } catch (error) {
            console.log(`SKIP case ${from}, the source could not be made or read: ${String(error).slice(0, 300)}\n  ${JSON.stringify(source)}`);
            count(refusals, "(source skipped)");
            return;
         }
         for (let seed = from; seed < from + casesPerSource && seed < first + wanted && performance.now() < deadline; seed++) {
            if (seed < first) continue;
            const random = new Random(Math.imul(seed, 0x9e3779b1));
            await record({ source, clips: randomClips(random, opened.shape), ...randomOptions(random, opened.shape) }, seed, opened);
         }
         await opened.reference.close();
         await rm(opened.path, { force: true });
      };
      const real = flags.folder ? sampleFolder(resolve(flags.folder), new Random(first)) : null;
      let files = Number(flags.files);
      const base = Math.floor(first / casesPerSource) * casesPerSource;
      const lane = async () => {
         while (performance.now() < deadline) {
            const from = base + casesPerSource * next++;
            if (from >= first + wanted && !real) return;
            if (real) {
               if (files-- <= 0) return;
               const { value } = (await real.next()) as { value: string | undefined };
               if (!value) return;
               await group({ file: value }, from);
               continue;
            }
            const source = randomSource(new Random(Math.imul(from + 1, 0x85ebca6b)));
            if (!flags.only || JSON.stringify(source).includes(flags.only)) await group(source, from);
         }
      };
      await Promise.all(Array.from({ length: Number(flags.jobs) }, lane));
      const list = (map: Map<string, number>) => [...map].sort((a, b) => b[1] - a[1]);
      console.log(
         `\n${totals.cases} cases, ${totals.exports} files, ${totals.seconds.toFixed(0)}s of video in ${((performance.now() - started) / 1000).toFixed(0)}s. ` +
            `${totals.frames} frames compared, ${totals.encoded} of them encoded, the worst at ${totals.worst.toFixed(1)} dB.`
      );
      console.log(
         list(covered)
            .map(([key, value]) => `${key} ${value}`)
            .join(", ")
      );
      for (const [message, times] of list(refusals)) console.log(`Refused ${times}: ${message}`);
      for (const [kind, failure] of failures) console.log(`FAIL ${failure.count}x ${kind} (first in case ${failure.seed}): ${failure.message}`);
      if (failures.size) process.exitCode = 1;
      else assert.ok(totals.exports, "No case ran.");
   }
} finally {
   mediaCore.stop();
   if (!flags.keep) await rm(root, { recursive: true, force: true });
}
