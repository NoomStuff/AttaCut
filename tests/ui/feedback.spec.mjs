import { expect } from "@playwright/test";
import { test, waitForVideo } from "./app.mjs";
import { copyFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

test("saving a frame, failed exports and links all say what happened", async ({ launchApp, profile }) => {
   const app = await launchApp(profile, resolve("work/fixture.mp4"));
   const page = await app.firstWindow();
   await waitForVideo(page);
   await app.evaluate(({ shell }) => {
      globalThis.opened = [];
      shell.openExternal = async (url) => void globalThis.opened.push(url);
      shell.showItemInFolder = (path) => void globalThis.opened.push(path);
   });
   await page.keyboard.press("ControlOrMeta+Shift+e");
   const frame = page.getByRole("dialog", { name: "Export frame", exact: true });
   await frame.getByLabel("Save frame to", { exact: true }).fill(join(profile, "missing"));
   await frame.getByRole("textbox", { name: "Frame filename", exact: true }).fill("still");
   await frame.getByRole("button", { name: "Export frame", exact: true }).click();
   await expect(frame.getByRole("alert")).toHaveText("This folder doesn't exist. Choose another one.");
   await frame.getByLabel("Save frame to", { exact: true }).fill(profile);
   await frame.getByRole("button", { name: "Export frame", exact: true }).click();
   await expect(page.locator(".notice")).toContainText('Saved "still.png".');
   expect(await readdir(profile)).toContain("still.png");
   await page.getByRole("button", { name: "Show in folder", exact: true }).click();
   await expect.poll(() => app.evaluate(() => globalThis.opened)).toEqual([join(profile, "still.png")]);

   await page.getByRole("button", { name: "Export", exact: true }).click();
   const panel = page.getByRole("dialog", { name: "Export video", exact: true });
   await panel.getByLabel("Save to", { exact: true }).fill(join(profile, "still.png"));
   await panel.getByRole("button", { name: "Export video", exact: true }).click();
   await expect(panel.getByRole("alert")).toHaveText("Choose an output folder, not a file.");
   await panel.getByLabel("Save to", { exact: true }).fill(profile);
   await expect(panel.getByRole("alert")).toHaveCount(0);
   await writeFile(join(profile, "taken.mp4"), "existing");
   await panel.getByRole("textbox", { name: "Combined filename", exact: true }).fill("taken");
   await panel.getByRole("button", { name: "Export video", exact: true }).click();
   await expect(page.getByRole("dialog", { name: "Replace existing file?", exact: true })).toContainText(/moves the old one to the (Recycle Bin|Trash)\./);
   await page.keyboard.press("Escape");
   await page.keyboard.press("Escape");
   await expect(page.getByRole("dialog")).toHaveCount(0);

   await page.getByRole("button", { name: "Help", exact: true }).click();
   await page.getByRole("menuitem", { name: "About", exact: true }).click();
   await page.getByRole("button", { name: "MIT License", exact: true }).click();
   await expect.poll(() => app.evaluate(() => globalThis.opened.at(-1))).toMatch(/^https:\/\/github\.com\/.+\/LICENSE$/);
});

test("the start screen drops a missing file, and a project that didn't open leaves the folder steps alone", async ({ launchApp, profile }) => {
   const gone = join(profile, "a.mp4");
   for (const name of ["a.mp4", "b.mp4", "c.mp4"]) await copyFile(resolve("work/fixture.mp4"), join(profile, name));
   const app = await launchApp(profile, gone);
   const page = await app.firstWindow();
   await waitForVideo(page);
   const { size, mtimeMs } = await stat(gone);
   const project = join(profile, "edit.attacut");
   const session = { path: join(profile, "nowhere.mp4"), size, modified: mtimeMs, clips: [], selectedId: null, past: [], future: [] };
   await writeFile(project, JSON.stringify({ format: "AttaCut", version: 1, relativeSource: null, session }));
   await app.evaluate(({ dialog }) => {
      dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
   });
   const open = (path) => app.evaluate(({ BrowserWindow }, path) => BrowserWindow.getAllWindows()[0].webContents.send("app:open-file", path), path);
   await open(join(profile, "b.mp4"));
   await expect(page.locator(".title-filename")).toHaveText("b.mp4");
   await waitForVideo(page);
   await open(project);
   await expect(page.locator(".loading-overlay")).toHaveCount(0);
   await expect(page.locator(".title-filename")).toHaveText("b.mp4");
   await page.keyboard.press("PageDown");
   await expect(page.locator(".title-filename")).toHaveText("c.mp4");
   await waitForVideo(page);
   await rm(gone);
   await page.getByRole("button", { name: "File", exact: true }).click();
   await page.getByRole("menuitem", { name: "Close video", exact: true }).click();
   const recent = page.getByRole("region", { name: "Recent videos", exact: true });
   await expect(recent.getByRole("listitem")).toHaveCount(2);
   await recent.getByRole("button", { name: "Remove a.mp4 from recent files", exact: true }).click();
   await expect(recent.getByRole("listitem")).toHaveCount(1);
   await expect(recent).toContainText("b.mp4");
});

test("the maximize button still matches the window after a reload", async ({ launchApp, profile }) => {
   test.skip(process.platform !== "win32", "Other systems draw their own window buttons.");
   const app = await launchApp(profile);
   const page = await app.firstWindow();
   await page.getByRole("button", { name: "Maximize window", exact: true }).click();
   const restore = page.getByRole("button", { name: "Restore window", exact: true });
   await expect(restore).toBeVisible();
   await page.reload();
   await expect(restore).toBeVisible();
   await restore.click();
   await expect(page.getByRole("button", { name: "Maximize window", exact: true })).toBeVisible();
});
