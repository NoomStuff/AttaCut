import { expect } from "@playwright/test";
import { test, waitForVideo } from "./app.mjs";
import { copyFile, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

async function open(app, path) {
   await app.evaluate(({ BrowserWindow }, path) => BrowserWindow.getAllWindows()[0].webContents.send("app:open-file", path), path);
}

test("restart with a missing source explains the problem and allows a new import", async ({ launchApp, profile }) => {
   const path = join(profile, "moved.mp4");
   await copyFile(resolve("work/fixture.mp4"), path);
   const app = await launchApp(profile, path);
   const page = await app.firstWindow();
   await waitForVideo(page);
   await app.close();
   const saved = JSON.parse(await readFile(join(profile, "session.json"), "utf8"));
   expect(saved.session.path).toBe(path);
   // The cancelled waveform decode can hold the file for a beat after close.
   await expect
      .poll(async () => {
         try {
            await rm(path);
            return true;
         } catch (error) {
            if (error.code === "EBUSY" || error.code === "EPERM") return false;
            throw error;
         }
      })
      .toBe(true);
   const restored = await launchApp(profile, "");
   const next = await restored.firstWindow();
   await expect(next.getByRole("status")).toContainText("can't be found");
   await expect(next.getByRole("button", { name: "Open file", exact: true })).toBeEnabled();
   await open(restored, resolve("work/fixture.mp4"));
   await waitForVideo(next);
   await expect(next.locator(".title-filename")).toHaveText("fixture.mp4");
});

test("planned export refuses a source changed in place", async ({ launchApp, profile }) => {
   const source = join(profile, "source.mp4");
   await copyFile(resolve("work/fixture.mp4"), source);
   const app = await launchApp(profile, source);
   const page = await app.firstWindow();
   await waitForVideo(page);
   const plan = await page.evaluate(async (directory) => {
      const sourceId = decodeURIComponent(new globalThis.URL(document.querySelector("video").currentSrc).pathname.slice(1));
      return globalThis.desktop.planExport({ sourceId, directory, items: [{ name: "refused", clip: { id: "whole", color: 0, start: 0, end: 18 } }] });
   }, profile);
   const existing = join(profile, "preserved.mp4");
   await writeFile(existing, "existing video");
   // Windows can retain the decoder's file handle after the initial frame.
   // Stop that reader while keeping the real source and export plan in app state.
   await page.locator("video").evaluate((video) => {
      video.pause();
      video.removeAttribute("src");
      video.load();
   });
   await expect
      .poll(async () => {
         try {
            await writeFile(source, "changed");
            return true;
         } catch (error) {
            if (error.code === "EBUSY" || error.code === "EPERM") return false;
            throw error;
         }
      })
      .toBe(true);
   await page.evaluate((id) => globalThis.desktop.startExport(id), plan.id);
   await expect(page.getByText("Export failed", { exact: true })).toBeVisible();
   await expect(page.getByRole("alert")).toContainText(/reopen|can't be found|no such file/i);
   expect(await readFile(existing, "utf8")).toBe("existing video");
   await expect(readFile(plan.items[0].outputPath)).rejects.toThrow();
   await copyFile(resolve("work/fixture.mp4"), source);
   await page.getByRole("button", { name: "Reload video", exact: true }).click();
   await waitForVideo(page);
   await expect(page.getByRole("button", { name: "Export", exact: true })).toBeEnabled();
});
