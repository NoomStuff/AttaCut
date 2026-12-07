import { expect } from "@playwright/test";
import { test, waitForVideo } from "./app.mjs";
import { copyFile, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";

async function folder(profile) {
   const path = join(profile, "recordings");
   await mkdir(path, { recursive: true });
   for (const name of ["clip 1.mp4", "clip 2.mp4", "clip 10.mp4"]) await copyFile(resolve("work/fixture.mp4"), join(path, name));
   return path;
}
const videoName = (page) => page.locator(".player-stage video").getAttribute("aria-label");

test("steps through the folder in name order and keeps each video's cuts", async ({ launchApp, profile }) => {
   const recordings = await folder(profile);
   const app = await launchApp(profile, join(recordings, "clip 2.mp4"));
   const page = await app.firstWindow();
   await waitForVideo(page);
   await expect(page.locator(".folder-step.previous")).toHaveAccessibleName("Previous video");
   await expect(page.locator(".folder-step.next")).toHaveAccessibleName("Next video");

   await page.locator(".timeline-viewport").click({ position: { x: 300, y: 20 } });
   await page.keyboard.press("s");
   await expect(page.locator(".timeline-track .clip-range")).toHaveCount(2);

   await page.keyboard.press("PageDown");
   await expect.poll(() => videoName(page)).toBe("clip 10.mp4");
   await waitForVideo(page);
   await expect(page.locator(".timeline-track .clip-range")).toHaveCount(1);
   // The last video has nothing after it.
   await expect(page.locator(".folder-step.next")).toHaveCount(0);

   await page.keyboard.press("PageUp");
   await expect.poll(() => videoName(page)).toBe("clip 2.mp4");
   await waitForVideo(page);
   await expect(page.locator(".timeline-track .clip-range")).toHaveCount(2);
   await page.keyboard.press("ControlOrMeta+z");
   await expect(page.locator(".timeline-track .clip-range")).toHaveCount(1);
   await page.keyboard.press("ControlOrMeta+Shift+z");

   // Passing over a video doesn't list it. Editing one does.
   const recent = await page.evaluate(() => globalThis.desktop.recentFiles());
   expect(recent.map((file) => file.name)).toEqual(["clip 2.mp4"]);
});

test("rapid steps land on the last one asked for", async ({ launchApp, profile }) => {
   const recordings = await folder(profile);
   const app = await launchApp(profile, join(recordings, "clip 1.mp4"));
   const page = await app.firstWindow();
   await waitForVideo(page);
   await page.keyboard.press("PageDown");
   await page.keyboard.press("PageDown");
   await expect.poll(() => videoName(page)).toBe("clip 10.mp4");
   await waitForVideo(page);
   await expect(page.locator(".folder-step.next")).toHaveCount(0);
   await page.keyboard.press("PageUp");
   await expect.poll(() => videoName(page)).toBe("clip 2.mp4");
});
