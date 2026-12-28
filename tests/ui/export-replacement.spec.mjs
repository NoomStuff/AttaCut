import { expect } from "@playwright/test";
import { test, waitForVideo } from "./app.mjs";
import { copyFile, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

test("a file that cannot go to the Recycle Bin is never replaced", async ({ launchApp, profile }) => {
   const source = join(profile, "source.mp4");
   await copyFile(resolve("work/fixture.mp4"), source);
   const existing = join(profile, "kept.mp4");
   await writeFile(existing, "existing video");
   const app = await launchApp(profile, source, { env: { ATTACUT_TEST_TRASH: "removable" } });
   const page = await app.firstWindow();
   await waitForVideo(page);
   const request = await page.evaluate((directory) => {
      const sourceId = document.querySelector(".player-surface").player.source.id;
      return { sourceId, directory, mode: "combined", name: "kept", items: [{ name: "kept", clip: { id: "part", color: 0, start: 1, end: 4 } }] };
   }, profile);
   const destinations = await page.evaluate((value) => globalThis.desktop.checkExportDestinations(value), request);
   expect(destinations.items[0]).toMatchObject({ danger: true, conflict: expect.stringContaining("won't replace it") });
   const plan = await page.evaluate((value) => globalThis.desktop.planExport(value), request);
   await page.evaluate((id) => globalThis.desktop.startExport(id, { overwrite: true }), plan.id);
   await expect(page.getByText("Export failed", { exact: true })).toBeVisible({ timeout: 30000 });
   await expect(page.locator(".job-failure-item")).toContainText("so AttaCut won't replace it");
   expect(await readFile(existing, "utf8")).toBe("existing video");
});

test("a file on a drive without a Recycle Bin is copied to this computer's before it is replaced", async ({ launchApp, profile }) => {
   const source = join(profile, "source.mp4");
   await copyFile(resolve("work/fixture.mp4"), source);
   const original = await readFile(source);
   const app = await launchApp(profile, source, { env: { ATTACUT_TEST_TRASH: "copied" } });
   const page = await app.firstWindow();
   await waitForVideo(page);
   await page.getByRole("textbox", { name: "Clip end", exact: true }).fill("00:05.00");
   await page.getByRole("textbox", { name: "Clip end", exact: true }).press("Tab");
   await page.getByRole("button", { name: "Export", exact: true }).click();
   await page.getByRole("textbox", { name: "Combined filename", exact: true }).fill("source");
   await expect(page.getByRole("img", { name: "Will replace the source video" })).toBeVisible();
   await page.getByRole("button", { name: "Export video", exact: true }).click();
   const dialog = page.getByRole("dialog", { name: "Replace source video?", exact: true });
   await expect(dialog).toContainText("restoring it puts it in your Videos folder.");
   await dialog.getByRole("checkbox").check();
   await page.getByRole("button", { name: "Replace source and export", exact: true }).click();
   await expect(page.getByText(/^video exported$/i)).toBeVisible({ timeout: 60000 });
   const trashed = await readdir(join(profile, "test-trash"));
   expect(trashed).toHaveLength(1);
   expect(await readFile(join(profile, "test-trash", trashed[0]))).toEqual(original);
   expect((await readFile(source)).length).toBeLessThan(original.length);
   expect(await readdir(join(profile, "test-videos"))).toEqual([]);
});
