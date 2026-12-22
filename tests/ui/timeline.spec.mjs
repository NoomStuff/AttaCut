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
   await page.evaluate(() => {
      const player = document.querySelector(".player-surface").player;
      player.addEventListener("frame", () => {
         globalThis.presentedFrameTime = player.frameTime;
      });
      globalThis.presentedFrameTime = player.frameTime;
   });
   const end = page.getByRole("textbox", { name: "Clip end", exact: true });
   await end.fill("00:02.00");
   await end.press("Tab");
   await page.getByRole("slider", { name: "Clip 1 end", exact: true }).click();
   const atFrame = async (time) => {
      await expect.poll(() => page.evaluate(() => document.querySelector(".player-surface").player.currentTime)).toBeCloseTo(time, 4);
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

test("skimming is off until it is turned on, and never moves the playhead", async ({ launchApp, profile }) => {
   const app = await launchApp(profile, resolve("work/fixture.mp4"));
   const page = await app.firstWindow();
   await waitForVideo(page);
   const bar = await page.locator(".timeline-viewport").boundingBox();
   const hover = async (at) => {
      await page.mouse.move(bar.x + bar.width * at, bar.y - 60);
      await page.mouse.move(bar.x + bar.width * at, bar.y + 36);
   };
   await hover(0.5);
   await page.waitForTimeout(400);
   await expect(page.locator(".skim-line")).toHaveCount(0);
   await page.getByRole("button", { name: "Settings", exact: true }).click();
   await page.getByRole("tab", { name: "Editing" }).click();
   await page.getByRole("switch", { name: "Timeline skimming" }).check();
   await page.keyboard.press("Escape");
   await page.getByRole("dialog", { name: "Settings" }).waitFor({ state: "detached" });
   await hover(0.5);
   await expect(page.locator(".skim-line.active")).toBeVisible();
   await expect(page.locator(".skim-time")).toBeVisible();
   await expect(page.locator(".skim-frame.showing")).toHaveCount(1);
   await expect.poll(() => page.evaluate(() => document.querySelector(".skim-frame").skimmer.shown?.exact)).toBe(true);
   expect(await page.evaluate(() => document.querySelector(".player-surface").player.currentTime)).toBe(0);
   await page.mouse.move(bar.x + bar.width * 0.5, bar.y - 60);
   await expect(page.locator(".skim-line.active")).toHaveCount(0);
   await expect(page.locator(".skim-time")).toHaveCount(0);
   await expect(page.locator(".skim-frame.showing")).toHaveCount(0);
   // The strip between the preview and the timeline counts as timeline.
   await page.mouse.move(bar.x + bar.width * 0.3, bar.y - 14);
   await page.mouse.move(bar.x + bar.width * 0.3 + 4, bar.y - 14);
   await expect(page.locator(".skim-line.active")).toBeVisible();
   await hover(0.7);
   await expect.poll(() => page.evaluate(() => document.querySelector(".skim-frame").skimmer.shown?.exact)).toBe(true);
   const wanted = await page.evaluate(() => {
      const { skimmer } = document.querySelector(".skim-frame");
      return skimmer.wanted / skimmer.source.clock.den;
   });
   await page.mouse.down();
   await page.mouse.up();
   await expect.poll(() => page.evaluate(() => document.querySelector(".player-surface").player.frameTime)).toBeCloseTo(wanted, 3);
   await expect(page.locator(".skim-frame.showing")).toHaveCount(0);
});

test("the timeline menu extends a clip to the spot that was clicked in a gap", async ({ launchApp, profile }) => {
   const app = await launchApp(profile, resolve("work/fixture.mp4"));
   const page = await app.firstWindow();
   await waitForVideo(page);
   const end = page.getByRole("textbox", { name: "Clip end", exact: true });
   await end.fill("00:02.00");
   await end.press("Tab");
   const handle = page.getByRole("slider", { name: "Clip 1 end", exact: true });
   await expect(handle).toHaveAttribute("aria-valuenow", "2");
   const bar = await page.locator(".timeline-viewport").boundingBox();
   await page.mouse.click(bar.x + bar.width * 0.5, bar.y + 36, { button: "right" });
   await expect(page.getByRole("menuitem", { name: "Keep this part", exact: true })).toBeVisible();
   await expect(page.getByRole("menuitem", { name: "Extend next clip to here", exact: true })).toHaveCount(0);
   await page.getByRole("menuitem", { name: "Extend previous clip to here", exact: true }).click();
   await expect.poll(async () => Number(await handle.getAttribute("aria-valuenow"))).toBeGreaterThan(8);
});
