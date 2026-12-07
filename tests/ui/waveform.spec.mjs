import { expect } from "@playwright/test";
import { mediaBinary, test, waitForVideo } from "./app.mjs";
import { execFileSync } from "node:child_process";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hasWaveformPixels } from "./waveform-pixels.mjs";

async function preferences(profile, values) {
   await writeFile(join(profile, "settings.json"), JSON.stringify({ version: 1, preferences: { updateCheck: false, ...values }, session: null }));
}
async function painted(page) {
   await expect.poll(() => hasWaveformPixels(page)).toBe(true);
}
async function trackFixture(profile) {
   const path = join(profile, "tracks.mp4");
   execFileSync(
      mediaBinary("ffmpeg"),
      [
         "-v",
         "error",
         "-f",
         "lavfi",
         "-i",
         "testsrc2=size=480x360:rate=30:duration=8",
         "-f",
         "lavfi",
         "-i",
         "anullsrc=r=48000:cl=stereo:d=8",
         "-f",
         "lavfi",
         "-i",
         "sine=frequency=660:duration=8",
         "-f",
         "lavfi",
         "-i",
         "aevalsrc=if(between(t\\,2\\,5)\\,0.5*sin(2*PI*440*t)\\,0):s=48000:d=8",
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
         "-pix_fmt",
         "yuv420p",
         "-c:a",
         "ac3",
         "-b:a",
         "128k",
         path,
      ],
      { windowsHide: true }
   );
   return path;
}

test("prepared preview maps a higher source track, persists peaks and reuses them after restart", async ({ launchApp, profile }) => {
   const path = await trackFixture(profile);
   await preferences(profile, { waveform: true, playbackAudio: { mode: "tracks", sourceTrackCount: 3, tracks: [{ position: 2, title: "", language: "" }] } });
   const app = await launchApp(profile, path);
   const page = await app.firstWindow();
   await waitForVideo(page);
   await painted(page).catch(async (error) => {
      console.log(
         await page.evaluate(() => ({
            video: {
               src: document.querySelector("video").currentSrc,
               ready: document.querySelector("video").readyState,
               seeking: document.querySelector("video").seeking,
            },
            canvases: [...document.querySelectorAll(".clip-waveform")].map((c) => [c.width, c.height]),
         }))
      );
      console.log(
         await app.evaluate(() =>
            globalThis.attacutTestIpc
               ? Object.fromEntries(
                    ["waveform:start", "waveform:cancel", "waveform:activity", "preview:prepare"].map((key) => [
                       key,
                       [globalThis.attacutTestIpc.count(key), globalThis.attacutTestIpc.ready(key)],
                    ])
                 )
               : null
         )
      );
      throw error;
   });
   expect(await page.evaluate(() => document.querySelector("video").currentSrc)).not.toContain("tracks.mp4");
   await expect.poll(async () => (await readdir(join(profile, "waveforms")).catch(() => [])).filter((name) => name.endsWith(".wave")).length).toBe(1);
   const names = await readdir(join(profile, "waveforms"));
   const cache = await readFile(
      join(
         profile,
         "waveforms",
         names.find((name) => name.endsWith(".wave"))
      )
   );
   expect(cache.subarray(16 + 500 * 3, 16 + 1500 * 3).every((value) => value === 0)).toBe(true);
   expect(cache[16 + 3500 * 3 + 2]).toBeGreaterThan(100);
   await app.close();
   const reopened = await launchApp(profile, path);
   const next = await reopened.firstWindow();
   await waitForVideo(next);
   await painted(next);
   expect((await readdir(join(profile, "waveforms"))).filter((name) => name.endsWith(".wave"))).toHaveLength(1);
});
