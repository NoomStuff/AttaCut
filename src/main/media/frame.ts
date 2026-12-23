import { withTemporaryOutput } from "./transaction";
import { publishOutput } from "./publish.ts";
import { join, resolve } from "node:path";
import type { FrameRequest } from "../../shared/types.ts";
import { assertSourceUnchanged, frameAt, readPath } from "./probe.ts";
import type { ProbedSource } from "./probe.ts";
import { mediaCore } from "./core.ts";
import { statOrNull } from "../files";
import { sanitizeName } from "../../shared/filename";

/** Saves the exact frame shown at `request.time`, upright and tone mapped like the player shows it. */
export async function exportFrame(source: ProbedSource, request: FrameRequest, signal?: AbortSignal): Promise<string> {
   signal?.throwIfAborted();
   await assertSourceUnchanged(source);
   const directory = resolve(request.directory);
   if (!(await statOrNull(directory))?.isDirectory()) throw new Error("This folder doesn't exist. Choose another one.");
   return withTemporaryOutput(directory, ".attacut-frame-", async (temporary) => {
      const path = join(temporary, `frame.${request.format}`);
      const pts = (await frameAt(source, Math.min(request.time, source.duration), signal)) + source.clock.origin;
      await mediaCore.call(
         "still",
         { path: readPath(source), stream: source.primaryVideoIndex, pts, format: request.format, quality: request.quality, output: path },
         { signal }
      );
      signal?.throwIfAborted();
      await assertSourceUnchanged(source);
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
