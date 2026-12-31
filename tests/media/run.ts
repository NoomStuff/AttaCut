import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { localMediaEnv } from "../../scripts/provision-media.ts";
import { mediaCore } from "../../src/main/media/core.ts";

// Within a lane suites run in this order. Some read files that earlier suites write under work/.
const suites = [
   "architecture",
   "verification",
   "waveform",
   "skim",
   "scenes",
   "cut-accuracy",
   "open-keyframes",
   "found-cuts",
   "cut-short",
   "header-space",
   "formats",
   "metadata",
   "aspect",
   "dynamic-hdr",
   "keyframes",
   "cancellation",
   "exports",
   "joins",
   "output-options",
] as const;
type Suite = (typeof suites)[number];
const isSuite = (value: string): value is Suite => suites.some((suite) => suite === value);

// formats writes work/formats, metadata writes work/details from it.
const needs: Partial<Record<Suite, Suite[]>> = {
   metadata: ["formats"],
   keyframes: ["formats", "metadata"],
   exports: ["formats", "metadata"],
   "output-options": ["formats", "metadata"],
};
const outputs: Partial<Record<Suite, string>> = { formats: "work/formats/results.json", metadata: "work/details/multiple-tracks.mkv" };

/** Suites that share no files run side by side, each lane in its own process. */
const lanes: Suite[][] = [
   ["cut-accuracy", "open-keyframes", "aspect", "dynamic-hdr", "cancellation", "joins"],
   ["formats", "metadata", "keyframes", "exports", "output-options"],
   ["architecture", "verification", "waveform", "skim", "scenes", "found-cuts", "cut-short", "header-space"],
];

const args = process.argv.slice(2);
const lane = process.env["ATTACUT_MEDIA_LANE"] === "1";
const fresh = args.includes("--fresh");
const requested = args.filter((arg) => arg !== "--fresh");
const unknown = requested.filter((name) => !isSuite(name));
if (unknown.length) throw new Error(`Unknown media suite ${unknown.join(", ")}. Choose from: ${suites.join(", ")}`);

let selected: Suite[] = [...suites];
if (requested.length) {
   const wanted = new Set(requested.filter(isSuite));
   for (const suite of requested.filter(isSuite)) {
      for (const need of needs[suite] ?? []) {
         const output = outputs[need];
         // Producer outputs are generated sources, so an earlier run's copy is reusable unless --fresh asks otherwise.
         if (fresh || wanted.has(need) || !output || !existsSync(output)) wanted.add(need);
         else if (!lane) console.log(`Reusing ${output} from an earlier ${need} run. Pass --fresh to rebuild it.`);
      }
   }
   selected = suites.filter((suite) => wanted.has(suite));
}

if (lane) {
   for (const suite of selected) {
      console.log(`\n=== media: ${suite}`);
      await import(`./${suite}.ts`);
   }
   mediaCore.stop();
} else {
   Object.assign(process.env, await localMediaEnv());
   await import("../create-fixtures.ts");
   const failed = await Promise.all(
      lanes.map(async (members) => {
         const run = members.filter((suite) => selected.includes(suite));
         if (!run.length) return [];
         const child = spawn(process.execPath, [import.meta.filename, ...run, ...(fresh ? ["--fresh"] : [])], {
            env: { ...process.env, ATTACUT_MEDIA_LANE: "1" },
         });
         const output: Buffer[] = [];
         for (const stream of [child.stdout, child.stderr]) stream.on("data", (data: Buffer) => output.push(data));
         const [code] = (await once(child, "close")) as [number | null];
         process.stdout.write(Buffer.concat(output));
         return code === 0 ? [] : [run.join(", ")];
      })
   );
   const names = failed.flat();
   if (names.length) throw new Error(`Media suites failed in: ${names.join("; ")}`);
}
