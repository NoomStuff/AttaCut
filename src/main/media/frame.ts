import { withTemporaryOutput } from "./transaction";
import { publishOutput } from "./publish.ts";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Crop, FrameRequest } from "../../shared/types.ts";
import { assertSourceUnchanged, frameAt, readPath } from "./probe.ts";
import type { ProbedSource } from "./probe.ts";
import { mediaCore } from "./core.ts";
import { statOrNull } from "../files";
import { sanitizeName } from "../../shared/filename";

async function renderStill(
   source: ProbedSource,
   { time, format, quality, crop }: Pick<FrameRequest, "time" | "format" | "quality" | "crop">,
   output: string,
   signal?: AbortSignal
): Promise<void> {
   const pts = (await frameAt(source, Math.min(time, source.duration), signal)) + source.clock.origin;
   await mediaCore.call(
      "still",
      { path: readPath(source), stream: source.primaryVideoIndex, pts, format, quality, output, ...(crop ? { crop } : {}) },
      { signal }
   );
   signal?.throwIfAborted();
   await assertSourceUnchanged(source);
}

/** The exact frame shown at `time` as PNG data, for the clipboard. */
export async function frameImage(source: ProbedSource, time: number, crop?: Crop, signal?: AbortSignal): Promise<Buffer> {
   await assertSourceUnchanged(source);
   return withTemporaryOutput(tmpdir(), ".attacut-frame-", async (temporary) => {
      const path = join(temporary, "frame.png");
      await renderStill(source, { time, format: "png", quality: 100, crop }, path, signal);
      return readFile(path);
   });
}

/** Saves the exact frame shown at `request.time`, upright and tone mapped like the player shows it. */
export async function exportFrame(source: ProbedSource, request: FrameRequest, signal?: AbortSignal): Promise<string> {
   signal?.throwIfAborted();
   await assertSourceUnchanged(source);
   const directory = resolve(request.directory);
   if (!(await statOrNull(directory))?.isDirectory()) throw new Error("This folder doesn't exist. Choose another one.");
   return withTemporaryOutput(directory, ".attacut-frame-", async (temporary) => {
      const path = join(temporary, `frame.${request.format}`);
      await renderStill(source, request, path, signal);
      const stem = sanitizeName(request.name.replace(/\.(png|jpe?g)$/i, ""));
      for (let suffix = 1; ; suffix++) {
         const destination = join(directory, `${stem}${suffix === 1 ? "" : ` (${suffix})`}.${request.format}`);
         try {
            await publishOutput(path, destination);
            return destination;
         } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
         }
      }
   });
}
