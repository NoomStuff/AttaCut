import { expect } from "@playwright/test";
import { appEnv, test, waitForVideo } from "./app.mjs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";

test("only development launches use a renderer server override", async ({ launchApp, profile }) => {
   let requests = 0;
   const server = createServer((_request, response) => {
      requests++;
      response.setHeader("Content-Type", "text/html");
      response.end('<html><body><main class="app-shell">Development renderer</main></body></html>');
   });
   await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
   const url = `http://127.0.0.1:${server.address().port}/`;
   try {
      const app = await launchApp(profile, undefined, {
         args: [resolve("work/fixture.mp4")],
         env: { ELECTRON_RENDERER_URL: url },
      });
      const page = await app.firstWindow();
      if (process.env.ATTACUT_EXECUTABLE) {
         expect(page.url()).toBe("app://editor/index.html");
         expect(await app.evaluate(({ app }) => app.isPackaged && !process.defaultApp)).toBe(true);
         await expect(page.locator(".title-filename")).toContainText("fixture.mp4");
         await waitForVideo(page);
         expect(requests).toBe(0);
         const executable = await app.evaluate(({ app }) => app.getPath("exe"));
         const args = process.env.CI && process.platform === "linux" ? ["--no-sandbox"] : [];
         await promisify(execFile)(executable, [...args, resolve("work/fixture.mkv")], {
            env: { ...appEnv, ELECTRON_RENDERER_URL: url, ATTACUT_USER_DATA: profile, ATTACUT_OPEN_FILE: "", ATTACUT_HIDDEN: "1" },
            windowsHide: true,
            timeout: 20000,
         });
         await expect(page.locator(".title-filename")).toContainText("fixture.mkv");
         expect(requests).toBe(0);
      } else {
         expect(page.url()).toBe(url);
         await expect(page.locator(".app-shell")).toHaveText("Development renderer");
         expect(requests).toBeGreaterThan(0);
      }
   } finally {
      server.closeAllConnections();
      await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
   }
});

test("local diagnostics save through the real bridge without recording filenames", async ({ launchApp, profile }) => {
   const app = await launchApp(profile, resolve("work/fixture.mp4"));
   const page = await app.firstWindow();
   await waitForVideo(page);
   const destination = resolve(profile, "diagnostics.json");
   await app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath });
   }, destination);
   await page.evaluate(() => globalThis.window.desktop.exportDiagnostics());
   let report;
   await expect
      .poll(async () => {
         try {
            report = JSON.parse(await readFile(destination, "utf8"));
            return true;
         } catch {
            return false;
         }
      })
      .toBe(true);
   expect(report.appVersion).toMatch(/^\d+\.\d+\.\d+/);
   expect(report.tools.ffmpeg).toMatch(/^ffmpeg version/);
   expect(report.media.container).toBe(".mp4");
   expect(report.operations.some((event) => event.action === "source:open")).toBe(true);
   expect(JSON.stringify(report)).not.toContain("fixture.mp4");
   expect(JSON.stringify(report)).not.toContain(profile);
});

test("a second process preserves active cache files and forwards file opens", async ({ launchApp, profile }) => {
   const app = await launchApp(profile, resolve("work/fixture.mp4"));
   const page = await app.firstWindow();
   // Instance forwarding needs an open source, not a decoded video frame.
   await expect(page.locator(".title-filename")).toContainText("fixture.mp4");
   await expect(page.locator(".clip-range:not(.exiting)")).toHaveCount(1);
   const previewFolder = resolve(profile, "previews");
   await mkdir(previewFolder, { recursive: true });
   const marker = resolve(previewFolder, "active-preview-marker");
   await writeFile(marker, "owned by the first process");
   const executable = await app.evaluate(({ app }) => app.getPath("exe"));
   const args = process.env.ATTACUT_EXECUTABLE ? [] : [resolve(".")];
   if (process.env.CI && process.platform === "linux") args.push("--no-sandbox");
   const options = { env: { ...appEnv, ATTACUT_HIDDEN: "1", ATTACUT_USER_DATA: profile, ATTACUT_OPEN_FILE: "" }, timeout: 20000, windowsHide: true };
   await promisify(execFile)(executable, args, options);
   expect(await readFile(marker, "utf8")).toBe("owned by the first process");
   await expect(page.locator(".title-filename")).toContainText("fixture.mp4");
   await promisify(execFile)(executable, [...args, "fixture.mkv"], { ...options, cwd: resolve("work") });
   await expect(page.locator(".title-filename")).toContainText("fixture.mkv");
   await promisify(execFile)(executable, [...args, pathToFileURL(resolve("work/fixture.mp4")).href], options);
   await expect(page.locator(".title-filename")).toContainText("fixture.mp4");
   expect(app.windows()).toHaveLength(1);
   if (process.env.ATTACUT_TEST_VISIBLE !== "1") {
      expect(
         await app.evaluate(({ BrowserWindow }) => {
            const window = BrowserWindow.getAllWindows()[0];
            return !window.isFocused() && (process.platform === "linux" ? window.isVisible() : window.getOpacity() === 0);
         })
      ).toBe(true);
   }
});

test("close flushes the final edit before the debounced session write", async ({ launchApp, profile }) => {
   const app = await launchApp(profile, resolve("work/fixture.mp4"));
   const page = await app.firstWindow();
   await waitForVideo(page);
   const start = page.getByRole("textbox", { name: "Clip start", exact: true });
   await start.fill("00:01.30");
   await start.press("Tab");
   await app.close();
   const settings = JSON.parse(await readFile(resolve(profile, "session.json"), "utf8"));
   expect(settings.session.clips[0].start).toBe(1.3);
   const restored = await launchApp(profile, "");
   const next = await restored.firstWindow();
   await waitForVideo(next);
   await expect(next.getByRole("slider", { name: "Clip 1 start", exact: true })).toHaveAttribute("aria-valuenow", "1.3");
});
