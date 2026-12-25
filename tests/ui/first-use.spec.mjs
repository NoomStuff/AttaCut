import { expect } from "@playwright/test";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { runMedia } from "../media-cli.ts";
import { mediaBinary, test, waitForVideo } from "./app.mjs";

const openFile = (app, path) => app.evaluate(({ BrowserWindow }, path) => BrowserWindow.getAllWindows()[0].webContents.send("app:open-file", path), path);

test("each video exports to its own folder until another one is chosen", async ({ launchApp, profile }) => {
   const paths = {};
   for (const name of ["first", "second", "chosen"]) {
      await mkdir(join(profile, name));
      if (name !== "chosen") await copyFile(resolve("work/fixture.mp4"), (paths[name] = join(profile, name, `${name}.mp4`)));
   }
   const app = await launchApp(profile, paths.first);
   const page = await app.firstWindow();
   await waitForVideo(page);
   const saveTo = page.getByRole("textbox", { name: "Save to", exact: true });
   const exportVideo = async () => {
      await page.getByRole("dialog").getByRole("button", { name: "Export video", exact: true }).click();
      await expect(page.getByText("Video exported", { exact: true })).toBeVisible({ timeout: 60000 });
   };
   const next = async (path, name) => {
      await openFile(app, path);
      await expect(page.locator(".player-stage .player-surface")).toHaveAttribute("aria-label", name);
      await waitForVideo(page);
      await page.getByRole("button", { name: "Export", exact: true }).click();
   };
   await page.getByRole("button", { name: "Export", exact: true }).click();
   await exportVideo();
   await next(paths.second, "second.mp4");
   await expect(saveTo).toHaveValue(join(profile, "second"));

   await page.getByRole("button", { name: "Dismiss export status" }).evaluate((button) => button.click());
   await saveTo.fill(join(profile, "chosen"));
   await exportVideo();
   await next(paths.first, "first.mp4");
   await expect(saveTo).toHaveValue(join(profile, "chosen"));
});

test("a download that stopped halfway opens up to where it stops and says so", async ({ launchApp, profile }) => {
   const whole = join(profile, "whole.mp4");
   const path = join(profile, "half.mp4");
   process.env.FFMPEG_PATH ??= mediaBinary("ffmpeg");
   await runMedia("ffmpeg", ["-v", "error", "-i", resolve("work/fixture.mp4"), "-c", "copy", "-movflags", "+faststart", whole]);
   const bytes = await readFile(whole);
   await writeFile(path, bytes.subarray(0, Math.round(bytes.length / 2)));
   const app = await launchApp(profile, path);
   const page = await app.firstWindow();
   await waitForVideo(page);
   await expect(page.getByText(/^"half\.mp4" is incomplete\. It stops at 0:\d\d instead of 0:18\.$/)).toBeVisible();
   const end = await page.getByRole("textbox", { name: "Clip end" }).inputValue();
   expect(Number(end.split(":")[1])).toBeGreaterThan(2);
   expect(Number(end.split(":")[1])).toBeLessThan(17);
});
