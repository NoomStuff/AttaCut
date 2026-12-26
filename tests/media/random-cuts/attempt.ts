import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { extname, join } from "node:path";
import { ExportService } from "../../../src/main/exports.ts";
import { probeSource } from "../../../src/main/media/probe.ts";
import type { ProbedSource } from "../../../src/main/media/probe.ts";
import type { Case, Shape } from "./cases.ts";
import { checkExport, readReference } from "./check.ts";
import type { Fault, Measurements, Range, Reference } from "./check.ts";
import { Random } from "./random.ts";
import { buildSource } from "./source.ts";

/** Where cases keep their files, and how thoroughly they are checked. */
export interface Setting {
   root: string;
   hardware?: boolean;
   keep?: boolean;
}
const exportTimeout = 120_000;

export interface Opened {
   path: string;
   probed: ProbedSource;
   reference: Reference;
   shape: Shape;
}
/** Recordings are only ever read, and cut from a copy. */
async function copyRecording(file: string, root: string): Promise<string> {
   const copy = join(root, `recording-${randomUUID()}${extname(file).toLowerCase()}`);
   await copyFile(file, copy);
   return copy;
}
export async function openSource(source: Case["source"], { root, hardware }: Setting): Promise<Opened> {
   const path = "file" in source ? await copyRecording(source.file, root) : await buildSource(source, root);
   const reference = await readReference(path, root, !!hardware);
   const probed = await probeSource(path);
   if (!reference.decoded.pictures.length) throw new Error("The source shows no pictures.");
   if (
      new Set(reference.packets.filter((packet) => packet.stream === reference.video.index && !packet.silent).map((packet) => packet.pts)).size <
      reference.decoded.pictures.length
   )
      throw new Error("The source gives several pictures the same time.");
   const keyTimes = reference.packets.filter((packet) => packet.stream === reference.video.index && packet.key).map((packet) => packet.pts);
   const { pictures } = reference.decoded;
   const keys = keyTimes.map((time) => pictures.findIndex((picture) => Math.abs(picture.time - time) < 0.0005)).filter((index) => index >= 0);
   return { path, probed, reference, shape: { frames: pictures.length, keys, audioTracks: probed.streams.filter((stream) => stream.type === "audio").length } };
}

export interface Outcome {
   faults: Fault[];
   refusal?: string;
   measured: Measurements[];
}
async function runCase(value: Case, opened: Opened, random: Random, { root, hardware, keep }: Setting): Promise<Outcome> {
   const { probed, reference } = opened;
   const { pictures } = reference.decoded;
   const at = (frame: number, nudge: number) => {
      if (frame >= pictures.length) return probed.duration;
      const time = pictures[frame]!.time;
      return Math.max(0, time + nudge * ((pictures[frame + 1]?.time ?? probed.duration) - time));
   };
   const audio = probed.streams.filter((stream) => stream.type === "audio").map((stream) => stream.index);
   const audioTracks = value.audio && value.audio.map((position) => audio[position]!);
   // Clips that touch share one time, as in the editor.
   const touches = (frame: number) => value.clips.some((clip) => clip.first === frame) && value.clips.some((clip) => clip.last === frame);
   const clips = value.clips.map(({ first, last, nudge }) => ({
      start: at(first, first && !touches(first) ? nudge : 0),
      end: at(last, touches(last) ? 0 : nudge),
   }));
   // Some files claim to end where their last frame starts, so it cannot be selected on its own.
   if (clips.some((clip) => clip.end <= clip.start)) return { faults: [], refusal: "(no time to select)", measured: [] };
   const folder = await mkdtemp(join(root, "export-"));
   const settings = {
      sourceId: probed.id,
      items: clips.map((clip, index) => ({ name: `clip-${index}`, clip: { id: String(index), color: 0, ...clip } })),
      mode: value.combined ? ("combined" as const) : ("separate" as const),
      lossless: value.lossless,
      container: value.container,
      audioTracks,
   };
   const service = new ExportService(() => {});
   const measured: Measurements[] = [];
   try {
      const reports = await service.inspect(probed, settings);
      const plan = await service.plan(probed, { ...settings, directory: folder });
      const refused = plan.items.find((item) => item.method === "unsupported");
      if (refused) return { faults: [], refusal: refused.message, measured };
      service.start(plan.id, { mediaChanges: true, substantialEncoding: true });
      const timer = setTimeout(() => service.cancel(), exportTimeout);
      await service.waitForIdle();
      clearTimeout(timer);
      const planned = reports.map((report) => ({ start: report.clip.start, end: report.clip.end, encodedSeconds: report.encodedSeconds }));
      const selected = selectedRanges(clips, planned, value);
      const faults: Fault[] = [];
      for (const [index, item] of service.current!.items.entries()) {
         if (item.status !== "completed") {
            // Known limits, refused after trying: streams without real keyframes, and lossless joins at an open one.
            if (item.error?.startsWith("This video's clips can't be joined without re-encoding.")) return { faults: [], refusal: item.error, measured };
            if (
               "extra" in value.source &&
               value.source.extra === "intra-refresh=1" &&
               /No output was published|Try a nearby cut|No video frames were found/.test(item.error ?? "")
            )
               return { faults: [], refusal: item.error!, measured };
            faults.push({
               kind: `failed: ${item.error?.replace(/[\d.]+/g, "#") ?? item.status}`,
               message: item.error ?? "The export was cancelled after two minutes.",
            });
            continue;
         }
         const pick = <T>(list: T[]) => (value.combined ? list : [list[index]!]);
         const result = await checkExport(
            reference,
            item.outputPath,
            { selected: pick(selected), planned: pick(planned), lossless: value.lossless, audioTracks, mp4: /\.(mp4|mov|m4v)$/.test(item.outputPath) },
            random,
            !!hardware
         );
         measured.push(result.measured);
         faults.push(...result.faults);
      }
      return { faults, measured };
   } finally {
      if (keep) console.log(`Kept ${folder}, source ${opened.path}`);
      else await rm(folder, { recursive: true, force: true });
   }
}

/** What each planned range has to hold: a clip, clips that touch, or for a lossless cut every clip it widened into. */
function selectedRanges(clips: Range[], planned: Range[], { combined, lossless }: Case): Range[] {
   if (!combined) return clips;
   if (lossless)
      return planned.map((range, index) => {
         const until = planned[index + 1]?.start ?? Infinity;
         const inside = clips.filter((clip) => (clip.start + clip.end) / 2 > range.start && (clip.start + clip.end) / 2 < until);
         return { start: inside[0]!.start, end: inside.at(-1)!.end };
      });
   const joined: Range[] = [];
   for (const clip of clips) {
      const previous = joined.at(-1);
      if (previous?.end === clip.start) previous.end = clip.end;
      else joined.push({ ...clip });
   }
   return joined;
}

/** Runs a case on its own files, with anything that throws reported as a fault. */
export async function attempt(value: Case, seed: number, setting: Setting, opened?: Opened): Promise<Outcome> {
   let own: Opened | undefined;
   try {
      own = opened ? undefined : await openSource(value.source, setting);
      return await runCase(value, (opened ?? own)!, new Random(seed ^ 0x5bd1e995), setting);
   } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { faults: [{ kind: `error: ${message.split("\n")[0]!.replace(/[\d.]+/g, "#")}`, message }], measured: [] };
   } finally {
      await own?.reference.close();
      if (own && "file" in value.source && !setting.keep) await rm(own.path, { force: true });
   }
}
