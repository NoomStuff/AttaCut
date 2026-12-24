import { expect } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test, waitForPlaybackTime, waitForVideo } from "./app.mjs";
import { expectFrameMatches } from "./media-checks.mjs";

const mod = process.platform === "darwin" ? "Meta" : "Control";

async function open(launchApp, profile) {
   const app = await launchApp(profile, resolve("work/fixture.mp4"));
   const page = await app.firstWindow();
   await waitForVideo(page);
   return { app, page };
}
/** Where the frame in the overview starts, in percent of the whole bar. */
const overviewStart = (page) =>
   page.locator(".overview-window").evaluate((element) => {
      const bar = element.parentElement.getBoundingClientRect();
      return ((element.getBoundingClientRect().left - bar.left) / bar.width) * 100;
   });
async function goTo(page, query) {
   await page.keyboard.press(`${mod}+K`);
   await page.getByRole("combobox", { name: "Search commands" }).fill(query);
   await page.keyboard.press("Enter");
   await expect(page.locator(".command-palette[open]")).toHaveCount(0);
}

test("the command palette goes to times, steps and clips, and still finds commands", async ({ launchApp, profile }) => {
   const { page } = await open(launchApp, profile);
   await goTo(page, "0:03");
   await waitForPlaybackTime(page, 3);
   await goTo(page, "+1.5");
   await waitForPlaybackTime(page, 4.5);
   await page.keyboard.press("s");
   await expect(page.locator(".timeline-track .clip-range:not(.leaving)")).toHaveCount(2);
   await goTo(page, "0:01");
   await waitForPlaybackTime(page, 1);
   await goTo(page, "clip 2");
   await waitForPlaybackTime(page, 4.5);
   await expect(page.locator(".clip-name")).toContainText("Clip 2");
   await page.keyboard.press(`${mod}+K`);
   await page.getByRole("combobox", { name: "Search commands" }).fill("start");
   await expect(page.getByRole("option").filter({ hasText: "Go to" })).toHaveCount(0);
});

test("undo names the edit and scrolls to it", async ({ launchApp, profile }) => {
   const { page } = await open(launchApp, profile);
   const undo = page.locator('.toolbar [data-command="undo"]');
   const redo = page.locator('.toolbar [data-command="redo"]');
   await expect(undo).toHaveAccessibleName("Undo");
   await goTo(page, "0:02");
   await waitForPlaybackTime(page, 2);
   await page.keyboard.press("s");
   await expect(undo).toHaveAccessibleName("Undo split");
   await page.keyboard.press("Delete");
   await expect(undo).toHaveAccessibleName("Undo delete");
   await goTo(page, "0:09");
   await waitForPlaybackTime(page, 9);
   for (let presses = 0; presses < 8; presses++) await page.keyboard.press("=");
   const windowStart = () => overviewStart(page);
   await expect.poll(windowStart).toBeGreaterThan(30);
   await page.keyboard.press(`${mod}+Z`);
   await expect(undo).toHaveAccessibleName("Undo split");
   await expect(redo).toHaveAccessibleName("Redo delete");
   await page.keyboard.press(`${mod}+Z`);
   await expect.poll(windowStart).toBeLessThan(25);
   await expect(redo).toHaveAccessibleName("Redo split");
});

test("the overview shows while zoomed in and moves the view, also during playback", async ({ launchApp, profile }) => {
   const { page } = await open(launchApp, profile);
   const overview = page.locator(".timeline-overview");
   await expect(overview).toHaveAttribute("data-shown", "false");
   for (let presses = 0; presses < 5; presses++) await page.keyboard.press("=");
   await expect(overview).toHaveAttribute("data-shown", "true");
   const bar = await overview.boundingBox();
   const start = () => overviewStart(page);
   await page.keyboard.press("Space");
   await expect.poll(() => page.evaluate(() => document.querySelector(".player-surface").player.paused)).toBe(false);
   await page.mouse.move(bar.x + 10, bar.y + bar.height / 2);
   await page.mouse.down();
   await page.mouse.move(bar.x + bar.width - 5, bar.y + bar.height / 2, { steps: 5 });
   await page.waitForTimeout(500);
   expect(await start()).toBeGreaterThan(40);
   await page.mouse.up();
   await page.keyboard.press("Space");
   await page.keyboard.press("f");
   await expect(overview).toHaveAttribute("data-shown", "false");
});

test("zooming while dragging the overview keeps its frame under the pointer", async ({ launchApp, profile }) => {
   const { page } = await open(launchApp, profile);
   for (let presses = 0; presses < 5; presses++) await page.keyboard.press("=");
   await page.waitForTimeout(400);
   const frame = page.locator(".overview-window");
   const box = await frame.boundingBox();
   const bar = await page.locator(".timeline-overview").boundingBox();
   const x = bar.x + bar.width / 2;
   const y = bar.y + bar.height / 2;
   await page.mouse.move(box.x + box.width / 4, y);
   await page.mouse.down();
   await page.mouse.move(x, y, { steps: 5 });
   for (const delta of [-120, -120, 120]) {
      await page.mouse.wheel(0, delta);
      await page.waitForTimeout(300);
      const now = await frame.boundingBox();
      expect(Math.abs(now.x + now.width / 4 - x)).toBeLessThan(2);
   }
   expect((await frame.boundingBox()).width).toBeLessThan(box.width - 5);
   await page.mouse.up();
});

test("a frame can be stepped to and copied", async ({ launchApp, profile }) => {
   const { app, page } = await open(launchApp, profile);
   const clipboardFrame = async () => {
      const bytes = await app.evaluate(async ({ clipboard }) => {
         const [item] = await clipboard.read();
         return [...new Uint8Array(await (await item.getType("image/png")).arrayBuffer())];
      });
      const path = join(profile, "clipboard.png");
      await writeFile(path, new Uint8Array(bytes));
      return path;
   };
   await goTo(page, "0:02");
   await waitForPlaybackTime(page, 2);
   await page.keyboard.press(`${mod}+Shift+C`);
   await expect(page.getByText("Copied the frame at 0:02.00.")).toBeVisible();
   await expectFrameMatches(resolve("work/fixture.mp4"), 2, await clipboardFrame());
   await page.locator('.toolbar [data-command="frame"]').click();
   const dialog = page.getByRole("dialog", { name: "Export frame", exact: true });
   const shown = dialog.locator(".frame-steps time");
   await expect(shown).toHaveText("0:02.000");
   await page.keyboard.press(".");
   await expect(shown).toHaveText("0:02.033");
   await dialog.getByRole("button", { name: "Next frame", exact: true }).click();
   await expect(shown).toHaveText("0:02.067");
   await dialog.getByRole("button", { name: "Copy", exact: true }).click();
   await expect(dialog.getByRole("button", { name: "Copied", exact: true })).toBeVisible();
   const time = await page.evaluate(() => document.querySelector(".player-surface").player.frameTime);
   await expectFrameMatches(resolve("work/fixture.mp4"), time, await clipboardFrame());
   await page.keyboard.press(",");
   await expect(dialog.getByRole("button", { name: "Copy", exact: true })).toBeVisible();
});

test("folders exported to are offered again after a restart", async ({ launchApp, profile }) => {
   const folder = join(profile, "keepers");
   await mkdir(folder);
   const { app, page } = await open(launchApp, profile);
   await page.locator('.toolbar [data-command="frame"]').click();
   const recent = page.getByRole("button", { name: "Recent folders" });
   await expect(page.locator(".frame-steps time")).toHaveText("0:00.000");
   await expect(recent).toHaveCount(0);
   await page.getByRole("textbox", { name: "Save frame to", exact: true }).fill(folder);
   await page.getByRole("dialog").getByRole("button", { name: "Export frame", exact: true }).click();
   await expect(page.getByRole("dialog", { name: "Export frame", exact: true })).toHaveCount(0);
   await app.close();
   const again = await open(launchApp, profile);
   await again.page.locator('.toolbar [data-command="frame"]').click();
   const field = again.page.getByRole("textbox", { name: "Save frame to", exact: true });
   await expect(field).toHaveValue(resolve("work"));
   await again.page.getByRole("button", { name: "Recent folders" }).click();
   await again.page.getByRole("option", { name: folder }).click();
   await expect(field).toHaveValue(folder);
});
