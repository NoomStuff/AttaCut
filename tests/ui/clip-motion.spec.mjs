import { expect } from "@playwright/test";
import { test, waitForPlaybackTime, waitForVideo } from "./app.mjs";
import { resolve } from "node:path";

const clips = ".timeline-track [data-clip-id]";
/** Records `read` on every display frame until the returned function collects the values. */
async function record(page, read) {
   await page.evaluate((source) => {
      const read = new Function(`return (${source})()`);
      const state = (globalThis.recording = { values: [], going: true });
      const step = () => {
         state.values.push(read());
         if (state.going) globalThis.requestAnimationFrame(step);
      };
      step();
   }, read.toString());
   return () =>
      page.evaluate(() => {
         globalThis.recording.going = false;
         return globalThis.recording.values;
      });
}
async function openSplit(launchApp, profile) {
   const app = await launchApp(profile, resolve("work/fixture.mp4"));
   const page = await app.firstWindow();
   await waitForVideo(page);
   await page.waitForFunction(() => document.querySelector(".clip-waveform > canvas")?.width > 300);
   for (let second = 1; second <= 6; second++) await page.keyboard.press("ArrowRight");
   await waitForPlaybackTime(page, 6);
   await page.keyboard.press("s");
   await expect(page.locator(clips)).toHaveCount(2);
   return page;
}

test("a handle flicked and let go glides on to where the pointer was", async ({ launchApp, profile }) => {
   const page = await openSplit(launchApp, profile);
   const viewport = await page.locator(".timeline-viewport").boundingBox();
   const duration = await page.evaluate(() => document.querySelector(".player-surface").player.duration);
   const end = page.getByRole("slider", { name: "Clip 1 end", exact: true });
   for (const share of [0.08, 0.27, 0.11, 0.22]) {
      const handle = await end.boundingBox();
      const target = Math.round(viewport.x + viewport.width * share);
      const collect = await record(page, () => document.querySelector(".timeline-track [data-clip-id]").getBoundingClientRect().right);
      await page.mouse.move(handle.x + handle.width / 2, handle.y + 18);
      await page.mouse.down();
      await page.mouse.move(target, handle.y + 18);
      await page.mouse.up();
      await page.waitForTimeout(350);
      const edges = await collect();
      const time = ((target - viewport.x) / viewport.width) * duration;
      expect(Math.abs(Number(await end.getAttribute("aria-valuenow")) - time)).toBeLessThan(0.02);
      expect(Math.abs(edges.at(-1) - target)).toBeLessThan(2);
      const before = edges[0];
      const between = edges.filter((edge) => Math.abs(edge - before) > 3 && Math.abs(edge - target) > 3);
      expect(between.length, `frames between ${before} and ${target}`).toBeGreaterThan(0);
   }
});

test("clips carry their waveform while they come and go, and fade when highlighted", async ({ launchApp, profile }) => {
   const page = await openSplit(launchApp, profile);
   await page.addStyleTag({ content: ".clip-range { animation-duration: 1s !important; }" });
   const painted = (selector) =>
      page.evaluate((selector) => {
         const canvas = document.querySelector(selector);
         if (!canvas?.width) return false;
         const copy = Object.assign(document.createElement("canvas"), { width: canvas.width, height: canvas.height });
         const context = copy.getContext("2d");
         context.drawImage(canvas, 0, 0);
         return context.getImageData(0, 0, copy.width, copy.height).data.some((value) => value > 0);
      }, selector);
   const motion = (selector) =>
      page
         .locator(selector)
         .evaluate((element) => ({ opacity: Number(globalThis.getComputedStyle(element).opacity), scale: globalThis.getComputedStyle(element).scale }));
   await page.keyboard.press("Delete");
   await expect.poll(() => painted(".clip-range.leaving .lifted-waveform")).toBe(true);
   await expect.poll(async () => (await motion(".clip-range.leaving")).opacity).toBeLessThan(0.99);
   expect((await motion(".clip-range.leaving")).scale).not.toBe("none");
   await expect(page.locator(".clip-range.leaving")).toHaveCount(0);
   await page.keyboard.press("w");
   await expect.poll(() => painted(".clip-range.entering .lifted-waveform")).toBe(true);
   expect((await motion(".clip-range.entering")).opacity).toBeLessThan(1);
   await expect(page.locator(".lifted-waveform")).toHaveCount(0);
   await page.keyboard.press("e");
   await expect(page.locator(".clip-range.absorbed")).toHaveCount(1);
   await expect(page.locator(".clip-range.flash")).toHaveCount(1);
   await expect(page.locator(clips)).toHaveCount(1);
   await page.keyboard.press("s");
   await expect(page.locator(clips)).toHaveCount(2);
   await page.waitForTimeout(400);
   const collect = await record(page, () =>
      globalThis.getComputedStyle(document.querySelector(".timeline-track [data-clip-id]")).getPropertyValue("--clip-surface")
   );
   await page.keyboard.press("ArrowLeft");
   await page.waitForTimeout(350);
   expect(new Set(await collect()).size).toBeGreaterThan(3);
});
