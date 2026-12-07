import { expect } from "@playwright/test";
import { test, waitForVideo } from "./app.mjs";
import { resolve } from "node:path";

test("IPC refuses requests from another window", async ({ launchApp, profile }) => {
   const app = await launchApp(profile, resolve("work/fixture.mp4"));
   const page = await app.firstWindow();
   await waitForVideo(page);
   const result = await app.evaluate(async ({ BrowserWindow }) => {
      const other = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false, sandbox: false } });
      try {
         await other.loadURL("data:text/html,<p>Untrusted caller</p>");
         return await other.webContents.executeJavaScript(`require("electron").ipcRenderer.invoke("app:bootstrap")`);
      } finally {
         other.destroy();
      }
   });
   expect(result).toMatchObject({ ok: false, error: { code: "invalid-request", retryable: false } });
   await expect(page.locator(".title-filename")).toHaveText("fixture.mp4");
});
