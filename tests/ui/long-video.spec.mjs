import { expect } from "@playwright/test";
import { mediaBinary, test, waitForVideo } from "./app.mjs";
import { resolve } from "node:path";
import { mkdir } from "node:fs/promises";
import { execFileSync } from "node:child_process";

const longVideo = process.env.ATTACUT_LONG_VIDEO || resolve("work/long-video/two-hours.mp4");

test.beforeAll(async () => {
   if (process.env.ATTACUT_LONG_VIDEO) return;
   await mkdir("work/long-video", { recursive: true });
   const ffmpeg = mediaBinary("ffmpeg");
   const segment = resolve("work/long-video/segment.mp4");
   // Small pixels keep fixture generation cheap; 216,000 frames still exercise a real long index.
   // ATTACUT_LONG_VIDEO can replace it with a representative recording for decode benchmarks.
   execFileSync(
      ffmpeg,
      ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=64x64:rate=30", "-t", "1", "-c:v", "libx264", "-preset", "ultrafast", "-g", "30", segment],
      { windowsHide: true }
   );
   execFileSync(ffmpeg, ["-v", "error", "-y", "-stream_loop", "7199", "-i", segment, "-c", "copy", "-movflags", "+faststart", longVideo], {
      windowsHide: true,
   });
});

test("opens, plays, scrubs, and steps a multi-hour recording", async ({ launchApp, profile }) => {
   const application = await launchApp(profile, resolve(longVideo));
   const page = await application.firstWindow();
   await waitForVideo(page);
   // A two-hour recording must open natively without a proxy preview.
   await expect(page.getByText(/Preparing preview/i)).toHaveCount(0);

   // Playing advances the clock.
   await page.getByRole("button", { name: "Play", exact: true }).click();
   await page.waitForFunction(() => document.querySelector("video")?.currentTime > 1, undefined, { timeout: 30000 });
   await page.getByRole("button", { name: "Pause", exact: true }).click();

   // Jump across the recording: a cold seek into a far region must land, not spin.
   await page.getByRole("textbox", { name: "Clip start", exact: true }).fill("01:30:00");
   const seekStart = Date.now();
   await page.getByRole("textbox", { name: "Clip start", exact: true }).press("Tab");
   await page.waitForFunction(() => Math.abs(document.querySelector("video")?.currentTime - 5400) < 0.5, undefined, { timeout: 20000 });
   const seekMs = Date.now() - seekStart;
   console.log(`far seek landed in ${seekMs}ms`);
   // Completion is bounded above. Hardware benchmarks belong in the opt-in runner.

   // Frame stepping works deep into the recording.
   await page.locator(".title-filename").click();
   const beforeStep = await page.evaluate(() => document.querySelector("video").currentTime);
   await page.keyboard.press(".");
   await page.waitForFunction((before) => document.querySelector("video")?.currentTime > before, beforeStep);
   await page.waitForFunction(() => document.querySelector("video")?.readyState >= 2, undefined, { timeout: 15000 });
   expect(await page.evaluate(() => document.querySelector("video").error)).toBeNull();

   // At fit, a nearby cut must not claim the Merge action while splitting inside a clip.
   await page.keyboard.press("Shift+ArrowRight");
   await page.keyboard.press("s");
   await expect(page.getByRole("slider", { name: "Clip 2 start", exact: true })).toBeVisible();
   await page.keyboard.press("Shift+ArrowRight");
   await page.keyboard.press("Shift+ArrowRight");
   await expect(page.getByRole("button", { name: "Merge at playhead", exact: true })).toBeDisabled();
   await expect(page.getByRole("button", { name: "Split", exact: true })).toBeEnabled();

   // Another cold jump near the end, then resume ordinary source playback.
   await page.getByRole("textbox", { name: "Clip end", exact: true }).fill("01:54:00");
   await page.getByRole("textbox", { name: "Clip end", exact: true }).press("Tab");
   await page.waitForFunction(() => Math.abs(document.querySelector("video")?.currentTime - 6840) < 0.5, undefined, { timeout: 20000 });
   await page.getByRole("button", { name: "Play", exact: true }).click();
   await page.waitForFunction(() => document.querySelector("video")?.currentTime > 6840.2, undefined, { timeout: 30000 });
   expect(await page.evaluate(() => document.querySelector("video").error)).toBeNull();
});
