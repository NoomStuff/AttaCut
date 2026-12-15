import { expect } from "@playwright/test";
import { test, waitForVideo } from "./app.mjs";
import { basename } from "node:path";
import { existsSync, readFileSync } from "node:fs";

const formats = existsSync("work/formats/results.json") ? JSON.parse(readFileSync("work/formats/results.json", "utf8")) : [];
for (const format of formats) {
   test(`format playback: ${format.name}`, async ({ launchApp, profile }) => {
      test.setTimeout(120000);
      expect(format.passed).toBe(true);
      const paths = [format.source, format.output];
      expect(paths.every((path) => path && existsSync(path))).toBe(true);
      const application = await launchApp(profile, paths[0]);
      const page = await application.firstWindow();
      await waitForVideo(page);
      for (const [index, path] of paths.entries()) {
         if (index > 0) {
            await application.evaluate(({ dialog }, filePath) => {
               dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] });
            }, path);
            await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send("app:command", "open"));
         }
         const video = page.getByLabel(basename(path), { exact: true });
         await video.waitFor();
         await page.waitForFunction(() => {
            const player = document.querySelector(".player-surface")?.player;
            return player && (player.readyState >= 2 || player.error);
         });
         await page.getByRole("button", { name: "Play", exact: true }).click();
         await page.waitForFunction(() => document.querySelector(".player-surface")?.player.currentTime > 0.2, undefined, { timeout: 60000 });
         await page.getByRole("button", { name: "Pause", exact: true }).click();
         expect(await video.evaluate((canvas) => canvas.player.error)).toBeNull();
         expect(await video.evaluate((canvas) => canvas.player.videoWidth)).toBeGreaterThan(0);
         // Pausing shows the frame on screen, which can start just before the time playback reached.
         expect(await video.evaluate((canvas) => canvas.player.currentTime)).toBeGreaterThan(0.1);
         if (basename(path) === "transport.ts") {
            await page.getByRole("textbox", { name: "Clip start", exact: true }).fill("00:01.25");
            await page.getByRole("textbox", { name: "Clip start", exact: true }).press("Tab");
            await page.getByRole("button", { name: "Export", exact: true }).click();
            await expect(page.getByRole("button", { name: "Export video", exact: true })).toBeEnabled();
            await page.keyboard.press("Escape");
         }
         console.log("PASS", basename(path));
      }
   });
}
