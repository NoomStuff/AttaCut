import { execFileSync } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "@playwright/test";
import sharp from "sharp";
import { mediaBinary, test, waitForVideo } from "./app.mjs";

const ffmpeg = (...args) => execFileSync(mediaBinary("ffmpeg"), ["-v", "error", "-nostdin", "-y", ...args], { windowsHide: true });

/** A phone video: stored sideways and turned upright by players. The top quarter and a strip on the left are red, to be cut off. */
function phoneVideo(folder) {
   const [stored, path] = [join(folder, "stored.mp4"), join(folder, "phone.mp4")];
   const picture = "color=blue:size=360x640:rate=30:duration=2,drawbox=0:0:360:160:red:fill,drawbox=0:0:40:640:red:fill,transpose=2";
   ffmpeg("-f", "lavfi", "-i", picture, "-c:v", "libx264", "-pix_fmt", "yuv420p", stored);
   ffmpeg("-display_rotation", "-90", "-i", stored, "-c", "copy", path);
   return path;
}
const size = (page) => page.locator(".crop-bar output");
async function dragEdge(page, name, x, y) {
   const box = await page.getByRole("slider", { name }).boundingBox();
   const from = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
   await page.mouse.move(from.x, from.y);
   await page.mouse.down();
   await page.mouse.move(from.x + x / 2, from.y + y / 2);
   await page.mouse.move(from.x + x, from.y + y);
   await page.mouse.up();
}
/** Whether any red shows on the stage. */
async function redShown(page) {
   const shot = await page.locator(".player-surface").screenshot();
   const { data, info } = await sharp(shot).raw().toBuffer({ resolveWithObject: true });
   for (let at = 0; at < data.length; at += info.channels) if (data[at] > data[at + 2] + 60) return true;
   return false;
}

test("a crop drawn on a turned video reaches the preview, project, frame and export, and can be undone", async ({ launchApp, profile }) => {
   const project = join(profile, "cropped.attacut");
   const app = await launchApp(profile, phoneVideo(profile));
   const page = await app.firstWindow();
   await waitForVideo(page);
   await expect.poll(() => redShown(page)).toBe(true);

   await page.keyboard.press("x");
   await expect(size(page)).toContainText("360 × 640");
   await dragEdge(page, "Bottom edge", 0, -60);
   await expect(size(page)).not.toContainText("360 × 640");
   await page.keyboard.press("Escape");
   await expect(page.locator(".crop-editor")).toHaveCount(0);
   await expect(page.getByRole("button", { name: "Undo", exact: true })).toBeDisabled();

   await page.keyboard.press("x");
   const picture = await page.locator(".crop-picture").boundingBox();
   await dragEdge(page, "Top edge", 0, picture.height / 4 + 3);
   // 3:4 is close enough to snap to.
   await expect(size(page)).toHaveText(/360 × 480\s*3:4/);
   await page.getByRole("slider", { name: "Top edge" }).press("ArrowDown");
   await expect(size(page)).toContainText("360 × 478");
   await dragEdge(page, "Left edge", (picture.width * 45) / 360, 0);
   await expect(size(page)).not.toContainText("360 ×");
   const [width, height] = (await size(page).innerText()).match(/\d+/g).map(Number);
   expect(width).toBeLessThan(320);

   // Saving takes the rectangle on screen along.
   await app.evaluate(({ dialog }, path) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: path });
   }, project);
   await page.keyboard.press("ControlOrMeta+s");
   await expect(page.locator(".title-filename")).toHaveText("cropped.attacut");
   await expect(page.locator(".crop-editor")).toHaveCount(0);
   await expect.poll(() => redShown(page)).toBe(false);
   const saved = JSON.parse(await readFile(project, "utf8"));
   expect(saved.version).toBe(3);
   expect(saved.session.crop).toMatchObject({ width: height, height: width });

   await page.keyboard.press("ControlOrMeta+z");
   await expect.poll(() => redShown(page)).toBe(true);
   await expect(page.locator(".title-filename")).toHaveText("* cropped.attacut");
   await page.keyboard.press("ControlOrMeta+Shift+z");
   await expect(page.locator(".title-filename")).toHaveText("cropped.attacut");

   await page.keyboard.press("ControlOrMeta+Shift+e");
   await expect(page.locator(".frame-thumbnail")).toBeVisible();
   expect(await page.locator(".frame-thumbnail").evaluate((canvas) => [canvas.width, canvas.height])).toEqual([width, height]);
   await page.getByRole("button", { name: "Export frame", exact: true }).last().click();
   await expect(page.getByRole("dialog")).toHaveCount(0);
   const png = (await readdir(profile)).find((name) => name.endsWith(".png"));
   const still = sharp(join(profile, png));
   expect(await still.metadata()).toMatchObject({ width, height });
   expect((await still.stats()).channels[0].max).toBeLessThan(60);

   await page.keyboard.press("ControlOrMeta+e");
   await expect(page.locator(".export-note")).toContainText("Cropping re-encodes the video.");
   await page.getByRole("button", { name: "Export video", exact: true }).click();
   const output = join(profile, "phone (Trim).mp4");
   await expect.poll(async () => (await readdir(profile)).includes("phone (Trim).mp4"), { timeout: 30000 }).toBe(true);
   const frame = join(profile, "frame.png");
   ffmpeg("-i", output, "-frames:v", "1", frame);
   expect(await sharp(frame).metadata()).toMatchObject({ width, height });
   expect((await sharp(frame).stats()).channels[0].max).toBeLessThan(60);
   await app.close();

   const again = await launchApp(profile, project);
   const reopened = await again.firstWindow();
   await waitForVideo(reopened);
   await expect.poll(() => redShown(reopened)).toBe(false);
   await reopened.keyboard.press("x");
   await expect(size(reopened)).toContainText(`${width} × ${height}`);
   await expect.poll(() => redShown(reopened)).toBe(true);
   await reopened.getByRole("button", { name: "Show everything" }).click();
   await reopened.keyboard.press("Enter");
   await expect(reopened.locator(".crop-editor")).toHaveCount(0);
   await expect.poll(() => redShown(reopened)).toBe(true);
   await reopened.keyboard.press("ControlOrMeta+s");
   await expect(reopened.locator(".title-filename")).toHaveText("cropped.attacut");
   expect(JSON.parse(await readFile(project, "utf8")).session.crop).toBeUndefined();
});
