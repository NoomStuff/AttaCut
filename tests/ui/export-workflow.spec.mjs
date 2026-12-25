import { expectAudioMatches, expectCopiedFrameMatches, expectFrameMatches, inspectMedia } from "./media-checks.mjs";
import { expect } from "@playwright/test";
import { test, waitForPlaybackTime, waitForVideo } from "./app.mjs";
import { resolve, join } from "node:path";
import { mkdir, readdir } from "node:fs/promises";

test("export workflow", async ({ launchApp, profile }) => {
   const output = join(profile, "exports");
   await mkdir(output);
   const app = await launchApp(profile, resolve("work/fixture.mp4"));
   const page = await app.firstWindow();
   const waitForTime = (time) => waitForPlaybackTime(page, time);
   await waitForVideo(page);
   const scrub = await page.evaluate(async () => {
      const sourceId = document.querySelector(".player-surface").player.source.id;
      const data = await globalThis.desktop.scrubAudio(sourceId, [1]);
      return { sampleRate: data?.sampleRate, channels: data?.channels, bytes: data?.pcm?.byteLength ?? 0 };
   });
   expect(scrub.sampleRate).toBe(48000);
   expect(scrub.channels).toBe(2);
   expect(scrub.bytes).toBeGreaterThan(48000 * 2 * 2);
   const bar = await page.locator(".timeline-viewport").boundingBox();
   await page.mouse.move(bar.x + bar.width * 0.1, bar.y + 36);
   await page.mouse.down();
   await page.mouse.move(bar.x + bar.width * 0.4, bar.y + 36, { steps: 12 });
   await page.mouse.up();
   await page.waitForFunction(() => Number(document.querySelector(".timeline-time time")?.textContent?.split(":").at(-1)) > 2.5);
   await page.mouse.click(bar.x + bar.width * 0.4, bar.y + 36);
   await waitForTime(7.2);
   await page.keyboard.press("s");
   const start = page.getByRole("textbox", { name: "Clip start", exact: true });
   const end = page.getByRole("textbox", { name: "Clip end", exact: true });
   await start.fill("00:09.00");
   await start.press("Tab");
   await end.fill("00:16.00");
   await end.press("Tab");
   await page.mouse.click(bar.x + (bar.width * 12) / 18, bar.y + 36);
   await waitForTime(12);
   await page.getByRole("button", { name: "Previous cut", exact: true }).click();
   await waitForTime(9);
   await page.getByRole("button", { name: "Previous cut", exact: true }).click();
   await waitForTime(7.2);
   await page.getByRole("button", { name: "Next cut", exact: true }).click();
   await waitForTime(9);
   await page.getByRole("button", { name: "Preview audio tracks", exact: true }).click();
   // Shift keeps the menu open to mix both tracks.
   await page
      .getByRole("option")
      .nth(1)
      .click({ modifiers: ["Shift"] });
   await page
      .getByRole("option")
      .nth(0)
      .click({ modifiers: ["Shift"] });
   await page.getByRole("button", { name: "Snap to keyframes", exact: true }).click();
   await expect(page.getByRole("button", { name: "Snap to keyframes", exact: true })).toHaveAttribute("aria-pressed", "true");
   await expect(page.locator(".keyframe-tick").first()).toBeVisible();
   const handle = page.getByRole("slider", { name: "Clip 2 start", exact: true });
   await handle.focus();
   await handle.press("ArrowRight");
   await expect(handle).toHaveAttribute("aria-valuenow", "10");
   // The playhead follows the snapped handle with a seek; compare against where it settles.
   const frameTime = await page.evaluate(async () => {
      const player = document.querySelector(".player-surface").player;
      for (;;) {
         const time = player.currentTime;
         await new Promise((resolve) => setTimeout(resolve, 250));
         if (!player.seeking && player.readyState >= 2 && player.currentTime === time) return player.frameTime;
      }
   });
   await page.locator('.toolbar [data-command="frame"]').click();
   await page.getByRole("dialog", { name: "Export frame", exact: true }).waitFor();
   await expect(page.locator(".frame-thumbnail")).toBeVisible();
   expect(await page.getByRole("button", { name: "Close panel" }).evaluate((button) => button === document.activeElement)).toBe(false);
   await page.getByRole("textbox", { name: "Save frame to", exact: true }).fill(output);
   await page.getByRole("textbox", { name: "Frame filename", exact: true }).fill("test-frame");
   await page.getByRole("dialog").getByRole("button", { name: "Export frame", exact: true }).click();
   await expect(page.getByRole("dialog", { name: "Export frame", exact: true })).toHaveCount(0);
   expect(await readdir(output)).toContain("test-frame.png");
   await expectFrameMatches(resolve("work/fixture.mp4"), frameTime, join(output, "test-frame.png"));
   await page.getByRole("button", { name: "Mute preview", exact: true }).hover();
   await page.getByRole("slider", { name: "Preview volume", exact: true }).fill("0.2");
   await page.getByRole("button", { name: "Mute preview", exact: true }).click();
   await expect.poll(() => page.evaluate(() => document.querySelector(".player-surface").player.muted)).toBe(true);
   await page.getByRole("button", { name: "Settings", exact: true }).click();
   await page.getByRole("tab", { name: "Editing" }).click();
   await page.getByRole("switch", { name: "Play kept clips only" }).check();
   await page.keyboard.press("Escape");
   await page.getByRole("dialog", { name: "Settings" }).waitFor({ state: "detached" });
   await page.getByRole("button", { name: "Export", exact: true }).click();
   await page.getByRole("button", { name: "Single video", exact: true }).click();
   await page.getByLabel("Save to", { exact: true }).fill(output);
   await page.getByRole("textbox", { name: "Combined filename", exact: true }).fill("joined");
   await expect(page.getByRole("button", { name: "Audio tracks to export", exact: true })).toContainText("All audio tracks");
   await expect(page.getByRole("button", { name: "Export video", exact: true })).toBeEnabled();
   await expect(page.getByText("Cut details", { exact: true })).toHaveCount(0);
   await page.getByRole("button", { name: "Export video", exact: true }).click();
   await page.getByText(/^(video exported|\d+ clips exported)$/i).waitFor({ timeout: 60000 });
   expect(await readdir(output)).toContain("joined.mp4");
   const joined = join(output, "joined.mp4");
   const media = await inspectMedia(joined);
   expect(Number(media.format.duration)).toBeCloseTo(13.2, 1);
   expect(media.streams.filter((stream) => stream.codec_type === "audio")).toHaveLength(2);
   for (const [original, result] of [
      [0.5, 0.5],
      [6.7, 6.7],
      [10.5, 7.7],
      [15.5, 12.7],
   ])
      await expectFrameMatches(resolve("work/fixture.mp4"), original, joined, result);
   await page.getByRole("button", { name: "Dismiss export status", exact: true }).click();
   for (const [original, result] of [
      [1, 1],
      [11, 8.2],
   ])
      await expectCopiedFrameMatches(resolve("work/fixture.mp4"), original, joined, result);
   for (const track of [0, 1])
      for (const [original, result] of [
         [1, 1],
         [11, 8.2],
      ])
         await expectAudioMatches(resolve("work/fixture.mp4"), original, joined, result, track);
});

test("Enter exports from the panel, but not from a field or past a replace warning", async ({ launchApp, profile }) => {
   const output = join(profile, "exports");
   await mkdir(output);
   const app = await launchApp(profile, resolve("work/fixture.mp4"));
   const page = await app.firstWindow();
   await waitForVideo(page);
   const openPanel = async () => {
      await page.getByRole("button", { name: "Export", exact: true }).click();
      await expect(page.getByRole("button", { name: "Export video", exact: true })).toBeEnabled();
   };
   await openPanel();
   await page.getByLabel("Save to", { exact: true }).fill(output);
   const name = page.getByRole("textbox", { name: "Combined filename", exact: true });
   await name.fill("entered");
   await name.press("Enter");
   await page.waitForTimeout(300);
   await expect(page.getByRole("dialog", { name: "Export video", exact: true })).toBeVisible();
   await page.getByRole("heading", { name: "Export video", exact: true }).click();
   await page.keyboard.press("Enter");
   await page.getByText("Video exported", { exact: true }).waitFor({ timeout: 60000 });
   expect(await readdir(output)).toEqual(["entered.mp4"]);
   await openPanel();
   await page.getByRole("textbox", { name: "Combined filename", exact: true }).fill("entered");
   await page.getByRole("heading", { name: "Export video", exact: true }).click();
   await page.keyboard.press("Enter");
   const warning = page.getByRole("dialog", { name: "Replace existing file?", exact: true });
   await warning.waitFor();
   await page.keyboard.press("Enter");
   await page.waitForTimeout(300);
   await expect(warning).toBeVisible();
});

test("the file is made while the panel is open, and saved only by Export", async ({ launchApp, profile }) => {
   const output = join(profile, "exports");
   await mkdir(output);
   const app = await launchApp(profile, resolve("work/fixture.mp4"));
   const page = await app.firstWindow();
   await waitForVideo(page);
   const openPanel = async () => {
      await page.getByRole("button", { name: "Export", exact: true }).click();
      await page.getByLabel("Save to", { exact: true }).fill(output);
      await expect.poll(async () => (await readdir(output)).map((name) => name.slice(0, 9))).toEqual([".attacut-"]);
   };
   await openPanel();
   await page.keyboard.press("Escape");
   await expect.poll(() => readdir(output)).toEqual([]);
   await openPanel();
   const [work] = await readdir(output);
   const made = async () => (await readdir(join(output, work))).filter((name) => name.startsWith("output."));
   await expect.poll(made).toHaveLength(1);
   await page.getByRole("textbox", { name: "Combined filename", exact: true }).fill("made early");
   await page.waitForTimeout(500);
   expect(await readdir(output)).toEqual([work]);
   await page.getByRole("button", { name: "Export video", exact: true }).click();
   await page.getByText("Video exported", { exact: true }).waitFor({ timeout: 60000 });
   expect(await readdir(output)).toEqual(["made early.mp4"]);
});
