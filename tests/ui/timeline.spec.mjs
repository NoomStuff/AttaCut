import { expect } from "@playwright/test";
import { test, waitForVideo } from "./app.mjs";
import { resolve } from "node:path";

test("time fields keep readable precision and align to source frames without another edit", async ({ launchApp, profile }) => {
   const app = await launchApp(profile, resolve("work/fixture.mp4"));
   const page = await app.firstWindow();
   await waitForVideo(page);
   const field = page.getByRole("textbox", { name: "Clip start", exact: true });
   await field.fill("00:01.23");
   await field.press("Tab");
   const handle = page.getByRole("slider", { name: "Clip 1 start", exact: true });
   await expect.poll(async () => Number(await handle.getAttribute("aria-valuenow"))).toBeCloseTo(1.233333333, 5);
   await expect(page.locator(".time-feedback")).toHaveCount(0);
   await expect(page.locator(".timeline-time time").first()).toHaveText("0:01.23");
   const before = await handle.getAttribute("aria-valuenow");
   await expect(page.locator(".player-excluded")).toHaveClass(/hidden/);
   await expect(page.getByRole("button", { name: "Add clip in gap", exact: true })).toBeEnabled();
   await field.click();
   await expect(field).toHaveValue("0:01.23");
   await expect(field).toHaveAttribute("title", "0:01.233333");
   await field.press("Tab");
   expect(await handle.getAttribute("aria-valuenow")).toBe(before);
   await page.locator(".title-filename").click();
   await page.keyboard.press(process.platform === "darwin" ? "Meta+Z" : "Control+Z");
   await expect(handle).toHaveAttribute("aria-valuenow", "0");
});

test("frame stepping advances from the included end frame and can cross the cutoff", async ({ launchApp, profile }) => {
   const app = await launchApp(profile, resolve("work/fixture.mp4"));
   const page = await app.firstWindow();
   await waitForVideo(page);
   await page.locator("video").evaluate((video) => {
      const record = (_now, metadata) => {
         globalThis.presentedFrameTime = metadata.mediaTime;
         video.requestVideoFrameCallback(record);
      };
      video.requestVideoFrameCallback(record);
   });
   const end = page.getByRole("textbox", { name: "Clip end", exact: true });
   await end.fill("00:02.00");
   await end.press("Tab");
   await page.getByRole("slider", { name: "Clip 1 end", exact: true }).click();
   const video = page.locator("video");
   const atFrame = async (time) => {
      await expect.poll(() => video.evaluate((element) => element.currentTime)).toBeCloseTo(time, 4);
      await expect.poll(() => page.evaluate(() => globalThis.presentedFrameTime)).toBeCloseTo(time, 4);
   };
   await atFrame(2 - 1 / 30);
   await page.keyboard.press(",");
   await atFrame(2 - 2 / 30);
   await page.keyboard.press(".");
   await atFrame(2 - 1 / 30);
   await page.keyboard.press(".");
   await atFrame(2);
});
