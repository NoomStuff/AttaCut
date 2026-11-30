import { expect } from "@playwright/test";
import { test, waitForVideo } from "./app.mjs";
import { resolve } from "node:path";

test("injected progress renders separate success and error cards", async ({ launchApp, profile }, testInfo) => {
   const app = await launchApp(profile, resolve("work/fixture.mp4"));
   const page = await app.firstWindow();
   await waitForVideo(page);
   await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(800, 560));
   const message =
      "[aac @ 123] Input buffer exhausted before END element found\nThe filters 'Parsed_setpts_1' and 'format' do not have a common format and automatic conversion is disabled.";
   const job = {
      id: "status-test",
      sourceId: "not-the-active-source",
      replacesSource: false,
      directory: profile,
      running: false,
      items: [
         { id: "ok", name: "first.mp4", outputPath: resolve(profile, "first.mp4"), status: "completed", progress: 1, error: null },
         { id: "bad", name: "second.mp4", outputPath: resolve(profile, "second.mp4"), status: "failed", progress: 0, error: message },
      ],
   };
   await app.evaluate(({ BrowserWindow }, value) => BrowserWindow.getAllWindows()[0].webContents.send("export:progress", value), job);
   await expect(page.getByText("Clip exported", { exact: true })).toBeVisible();
   const errorCard = page.getByRole("alert").filter({ hasText: "Export failed" });
   await expect(errorCard).toBeVisible();
   await expect(errorCard).toContainText("color format");
   await expect(errorCard.getByText(message)).toBeHidden();
   await errorCard.getByText("Technical details").click();
   await expect(errorCard.getByText(message)).toBeVisible();
   await expect(errorCard.getByRole("button", { name: "Show in folder" })).toHaveCount(0);
   await expect(page.getByRole("button", { name: "Show in folder" })).toHaveCount(1);
   await app.evaluate(({ BrowserWindow }, value) => BrowserWindow.getAllWindows()[0].webContents.send("export:progress", value), {
      ...job,
      id: "all-failed",
      items: [job.items[1]],
   });
   const latest = page.locator('.notification-entry[data-job-id="all-failed"]');
   await expect(latest.getByRole("button", { name: "Show in folder" })).toHaveCount(0);
   await expect(latest.getByText("Export failed", { exact: true })).toBeVisible();
   const previous = page.locator('.notification-entry[data-job-id="status-test"]');
   await page.mouse.move(20, 20);
   await page.locator(".title-filename").click();
   await expect(previous).toHaveAttribute("inert", "");
   const notifications = page.getByRole("region", { name: "Exports" });
   const toggle = page.getByRole("button", { name: "1 earlier export 1 failed" });
   await expect(toggle).toHaveAttribute("aria-expanded", "false");
   await toggle.click();
   await expect(toggle).toHaveAttribute("aria-expanded", "true");
   await expect(previous).not.toHaveAttribute("inert");
   await page.screenshot({ path: testInfo.outputPath("notifications-expanded.png") });
   const bounds = await notifications.boundingBox();
   const dock = await page.locator(".editor-dock").boundingBox();
   expect(bounds.y + bounds.height).toBeLessThan(dock.y);
   await toggle.press("Escape");
   await expect(previous).toHaveAttribute("inert", "");
   const send = (value) => app.evaluate(({ BrowserWindow }, value) => BrowserWindow.getAllWindows()[0].webContents.send("export:progress", value), value);
   const running = { ...job, id: "running", running: true, items: [{ ...job.items[0], status: "running", progress: 0.4 }] };
   await send(running);
   await page.getByRole("button", { name: "Clear all" }).click();
   await expect(page.locator(".notification-entry")).toHaveCount(1);
   await expect(page.getByText("Exporting video", { exact: true })).toBeVisible();
   await send({ ...running, running: false, items: [job.items[0]] });
   await page.getByRole("button", { name: "Dismiss export status" }).click();
   await expect(notifications).toHaveCount(0);
});
