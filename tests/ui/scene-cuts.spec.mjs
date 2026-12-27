import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect } from "@playwright/test";
import { test, configureIpc, mediaBinary, waitForVideo } from "./app.mjs";

const fixture = resolve("work/scenes/ui-cuts.mp4");
const gapsFixture = resolve("work/scenes/ui-gaps.mp4");
const endCardFixture = resolve("work/scenes/ui-end-card.mp4");
const chaptersFile = resolve("work/scenes/ui-gaps-chapters.txt");
test.beforeAll(() => {
   mkdirSync(resolve("work/scenes"), { recursive: true });
   // Black until 0.52 and from 1.52 to 2.0, silence from 1.0 to 2.2, chapters at 1 and 2 seconds.
   writeFileSync(
      chaptersFile,
      [
         ";FFMETADATA1",
         ...["Intro", "Middle", "Outro"].flatMap((title, i) => [
            "[CHAPTER]",
            "TIMEBASE=1/1000",
            `START=${i * 1000}`,
            `END=${i * 1000 + 1000}`,
            `title=${title}`,
         ]),
      ].join("\n")
   );
   execFileSync(
      mediaBinary("ffmpeg"),
      [
         "-hide_banner",
         "-loglevel",
         "error",
         "-y",
         "-f",
         "lavfi",
         "-i",
         "color=white:s=160x90:r=25:d=3,drawbox=color=black:t=fill:enable='lt(t,0.5)+between(t,1.5,1.99)'",
         "-f",
         "lavfi",
         "-i",
         "aevalsrc='0.5*sin(440*2*PI*t)*not(between(t,1,2.2))':s=48000:d=3",
         "-i",
         chaptersFile,
         "-map",
         "0:v",
         "-map",
         "1:a",
         "-map_chapters",
         "2",
         "-c:v",
         "libx264",
         "-g",
         "250",
         "-c:a",
         "aac",
         gapsFixture,
      ],
      { windowsHide: true }
   );
   execFileSync(
      mediaBinary("ffmpeg"),
      [
         ...["-hide_banner", "-loglevel", "error", "-y"],
         ...["-f", "lavfi", "-i", "testsrc2=s=180x320:r=25:d=6"],
         ...["-f", "lavfi", "-i", "color=0x0D0E19:s=180x320:r=25:d=4,drawbox=x=70:y=140:w=40:h=40:c=white:t=fill"],
         ...["-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]", "-map", "[v]", "-c:v", "libx264", "-pix_fmt", "yuv420p"],
         endCardFixture,
      ],
      { windowsHide: true }
   );
   for (const [path, expression] of [[fixture, "gte(t,1)*lt(t,2)+gte(t,2.8)"]]) {
      execFileSync(
         mediaBinary("ffmpeg"),
         [
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            `color=black:s=160x90:r=25:d=3,drawbox=color=white:t=fill:enable='${expression}'`,
            "-c:v",
            "libx264",
            "-g",
            "250",
            "-sc_threshold",
            "0",
            path,
         ],
         { windowsHide: true }
      );
   }
});

test("scene detection splits all scenes in one undoable edit and the outro can be deleted", async ({ launchApp, profile }, testInfo) => {
   const app = await launchApp(profile, fixture);
   const page = await app.firstWindow();
   await waitForVideo(page);
   await configureIpc(app, "source:scenes", { after: "scene-layout" });
   const ranges = page.locator(".clip-range:not(.leaving)");
   await page.getByRole("button", { name: "Edit", exact: true }).click();
   await page.getByRole("menuitem", { name: "Auto detect cuts" }).click();
   const dialog = page.getByRole("dialog", { name: "Auto detect cuts" });
   await dialog.screenshot({ path: testInfo.outputPath("scene-cuts-scanning.png") });
   const anchors = [
      dialog,
      dialog.getByRole("group", { name: "Scene cut sensitivity" }),
      dialog.getByRole("button", { name: "Split clips", exact: true }),
      dialog.getByRole("button", { name: "Normal", exact: true }),
   ];
   const before = await Promise.all(anchors.map((anchor) => anchor.boundingBox()));
   const expectStable = async () => expect(await Promise.all(anchors.map((anchor) => anchor.boundingBox()))).toEqual(before);
   await expect.poll(() => app.evaluate(() => globalThis.attacutTestIpc.waiting("scene-layout"))).toBe(true);
   await expect(dialog.getByRole("progressbar")).toBeVisible();
   await expectStable();
   await dialog.screenshot({ path: testInfo.outputPath("scene-cuts-scanning.png") });
   await app.evaluate(() => globalThis.attacutTestIpc.release("scene-layout"));
   await expect(dialog.getByText("3 found", { exact: true })).toBeVisible();
   await expectStable();
   await expect(ranges).toHaveCount(1);
   await dialog.screenshot({ path: testInfo.outputPath("scene-cuts.png") });
   await dialog.getByRole("checkbox").first().uncheck();
   await expect(dialog.getByText("2 selected", { exact: true })).toBeVisible();
   await expectStable();
   await expect(dialog.getByRole("button", { name: "Split clips", exact: true })).toBeEnabled();
   await dialog.getByRole("checkbox").first().check();
   await dialog.getByRole("button", { name: "Split clips", exact: true }).click();
   await expect(dialog).not.toBeVisible();
   await expect(ranges).toHaveCount(4);
   await page.keyboard.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
   await expect(ranges).toHaveCount(1);
   await page.keyboard.press(process.platform === "darwin" ? "Meta+Shift+z" : "Control+Shift+z");
   await expect(ranges).toHaveCount(4);
   await ranges.last().click();
   await page.keyboard.press("Delete");
   await expect(ranges).toHaveCount(3);
});

test("an end card is marked, cut off in one click and brought back by one undo", async ({ launchApp, profile }, testInfo) => {
   const app = await launchApp(profile, endCardFixture);
   const page = await app.firstWindow();
   await waitForVideo(page);
   const mark = page.locator(".end-card");
   const button = page.getByRole("button", { name: "Cut off end card", exact: true });
   const end = page.getByRole("slider", { name: "Clip 1 end", exact: true });
   await expect(button).toBeVisible();
   await expect(end).toHaveAttribute("aria-valuenow", "10");
   await page.locator(".editor-dock").screenshot({ path: testInfo.outputPath("end-card.png") });
   await button.click();
   await expect(mark).toHaveCount(0);
   await expect(end).toHaveAttribute("aria-valuenow", "6");
   await page.keyboard.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
   await expect(end).toHaveAttribute("aria-valuenow", "10");
   await expect(button).toBeVisible();
   // Trimming by hand to before the card leaves nothing to offer.
   await end.focus();
   for (let step = 0; step < 5; step++) await page.keyboard.press("Shift+ArrowLeft");
   await expect(mark).toHaveCount(0);
});

test("the export panel offers the same cut for the other end cards in the folder", async ({ launchApp, profile }, testInfo) => {
   const folder = join(profile, "saved");
   mkdirSync(folder);
   for (const name of ["a.mp4", "b.mp4", "c.mp4", "d.mp4"]) copyFileSync(endCardFixture, join(folder, name));
   copyFileSync(gapsFixture, join(folder, "plain.mp4"));
   const trims = () => readdirSync(folder).filter((name) => name.includes("(Trim)"));
   const app = await launchApp(profile, join(folder, "b.mp4"));
   const page = await app.firstWindow();
   await waitForVideo(page);
   const cut = page.getByRole("button", { name: "Cut off end card", exact: true });
   const panel = page.getByRole("dialog", { name: "Export video" });
   const offer = page.getByRole("button", { name: /^Cut .* in this folder$/ });
   await expect(cut).toBeVisible();
   // Nothing is offered while the open video still has its own.
   await page.keyboard.press("ControlOrMeta+e");
   await expect(panel.getByRole("button", { name: "Export video", exact: true })).toBeEnabled();
   await page.waitForTimeout(500);
   await expect(offer).toHaveCount(0);
   await page.keyboard.press("Escape");
   await expect(panel).toHaveCount(0);

   await cut.click();
   await page.keyboard.press("ControlOrMeta+e");
   await expect(offer).toHaveText("Cut 3 more end cards in this folder");
   await panel.screenshot({ path: testInfo.outputPath("end-card-offer.png") });
   await offer.click();
   const overview = page.getByRole("dialog", { name: "Cut off end cards" });
   const pairs = overview.locator(".end-card-pair");
   await expect(pairs).toHaveCount(4);
   await expect(overview.locator("img")).toHaveCount(8);
   await page.keyboard.press("Escape");
   await expect(overview).toHaveCount(0);
   await expect(panel).toBeVisible();
   await offer.click();
   await overview.getByRole("button", { name: "Cut off the end card of c.mp4" }).click();
   await expect(overview.getByRole("button", { name: "Export 3 videos" })).toBeEnabled();
   // The names follow a pattern that only counts for this export.
   const names = overview.getByRole("combobox", { name: "Video names" });
   await overview.getByRole("button", { name: "Video names" }).click();
   await names.fill("no/slash");
   await expect(overview.getByRole("button", { name: "Export 3 videos" })).toBeDisabled();
   await page.keyboard.press("Escape");
   await overview.getByRole("button", { name: "Video names" }).click();
   await expect(names).toHaveValue("{source} (Trim)");
   await names.fill("{source} (Trim) ");
   await names.press("End");
   await names.pressSequentially("{clip n");
   await expect(page.getByRole("option")).toHaveText(["Clip number{n}"]);
   await page.keyboard.press("Enter");
   await expect(names).toHaveValue("{source} (Trim) {n}");
   await page.keyboard.press("Enter");
   await expect(names).toHaveCount(0);
   await overview.screenshot({ path: testInfo.outputPath("end-card-overview.png") });
   await page.keyboard.press("Enter");
   await expect(page.getByText("3 videos exported")).toBeVisible();
   expect(trims().sort()).toEqual(["a (Trim) 2.mp4", "b (Trim) 1.mp4", "d (Trim) 3.mp4"]);
   await page.keyboard.press("ControlOrMeta+e");
   await expect(panel).toBeVisible();
   await expect(offer).toHaveCount(0);
});

test("cutting end cards from a folder asks before replacing the originals", async ({ launchApp, profile }) => {
   const folder = join(profile, "saved");
   mkdirSync(folder);
   const names = ["a.mp4", "b.mp4", "c.mp4"];
   for (const name of names) copyFileSync(endCardFixture, join(folder, name));
   const original = statSync(endCardFixture).size;
   const replaced = () => names.filter((name) => statSync(join(folder, name), { throwIfNoEntry: false })?.size !== original);
   const app = await launchApp(profile, join(folder, "b.mp4"));
   const page = await app.firstWindow();
   await waitForVideo(page);
   await page.getByRole("button", { name: "Cut off end card", exact: true }).click();
   await page.keyboard.press("ControlOrMeta+e");
   await page.getByRole("button", { name: "Cut 2 more end cards in this folder" }).click();
   const overview = page.getByRole("dialog", { name: "Cut off end cards" });
   const rename = async (pattern) => {
      await overview.getByRole("button", { name: "Video names" }).click();
      await overview.getByRole("combobox", { name: "Video names" }).fill(pattern);
      await page.keyboard.press("Enter");
   };
   await rename("Meme");
   await expect(overview.getByRole("img", { name: /export to the same file name/ })).toBeVisible();
   await rename("{source}");
   await expect(overview.getByRole("img", { name: "Will replace 3 original videos" })).toBeVisible();
   await overview.getByRole("button", { name: "Export 3 videos" }).click();
   const question = page.getByRole("dialog", { name: "Replace 3 original videos?" });
   const confirm = question.getByRole("button", { name: "Replace originals and export" });
   await expect(confirm).toBeDisabled();
   await question.getByRole("button", { name: "Cancel" }).click();
   await expect(question).toHaveCount(0);
   expect(replaced()).toEqual([]);
   await overview.getByRole("button", { name: "Export 3 videos" }).click();
   await question.getByRole("checkbox").check();
   await confirm.click();
   await expect(page.getByText("3 videos exported")).toBeVisible();
   expect(readdirSync(folder).sort()).toEqual(names);
   expect(replaced()).toEqual(names);
   await waitForVideo(page);
   await expect(page.getByText("Your timeline was reset")).toHaveCount(0);
});

const clipboard = (app) => app.evaluate(({ clipboard }) => clipboard.readText());
// The copy commands are out of the menus but stay bindable, so tests send them directly.
const runCommand = (app, id) => app.evaluate(({ BrowserWindow }, command) => BrowserWindow.getAllWindows()[0].webContents.send("app:command", command), id);
const copyCsv = async (page, app) => {
   await runCommand(app, "copyCsv");
   await expect(page.getByText(/^Copied \d+ clip times? as CSV\.$/)).toBeVisible();
   const [header, ...rows] = (await clipboard(app)).trim().split("\n");
   expect(header).toBe("start,end,duration");
   return rows.map((row) => row.split(",").map(Number));
};
const expectClips = (rows, expected) => {
   expect(rows).toHaveLength(expected.length);
   rows.forEach(([start, end, duration], i) => {
      expect(Math.abs(start - expected[i][0])).toBeLessThan(0.05);
      expect(Math.abs(end - expected[i][1])).toBeLessThan(0.05);
      expect(duration).toBeCloseTo(end - start, 3);
   });
};

test("silence and black frames remove parts of clips, with excluded ranges kept", async ({ launchApp, profile }, testInfo) => {
   const app = await launchApp(profile, gapsFixture);
   const page = await app.firstWindow();
   await waitForVideo(page);
   const ranges = page.locator(".clip-range:not(.leaving)");
   await page.getByRole("button", { name: "Edit", exact: true }).click();
   await page.getByRole("menuitem", { name: "Auto detect cuts" }).click();
   const dialog = page.getByRole("dialog", { name: "Auto detect cuts" });
   const modes = dialog.getByRole("group", { name: "Detect" });
   const remove = dialog.getByRole("button", { name: "Remove parts", exact: true });
   await modes.getByRole("button", { name: "Silence", exact: true }).click();
   await expect(dialog.getByText("1 found", { exact: true })).toBeVisible();
   await dialog.screenshot({ path: testInfo.outputPath("silence.png") });
   await remove.click();
   await expect(dialog).not.toBeVisible();
   await expect(ranges).toHaveCount(2);
   expectClips(await copyCsv(page, app), [
      [0, 1],
      [2.2, 3],
   ]);
   await page.keyboard.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
   await expect(ranges).toHaveCount(1);

   await page.getByRole("button", { name: "Edit", exact: true }).click();
   await page.getByRole("menuitem", { name: "Auto detect cuts" }).click();
   await modes.getByRole("button", { name: "Black frames", exact: true }).click();
   await expect(dialog.getByText("1 found", { exact: true })).toBeVisible();
   await dialog.getByRole("button", { name: "0.1 s", exact: true }).click();
   await expect(dialog.getByText("2 found", { exact: true })).toBeVisible();
   await dialog.screenshot({ path: testInfo.outputPath("black-frames.png") });
   await dialog.getByRole("checkbox").last().uncheck();
   await expect(dialog.getByText("1 selected", { exact: true })).toBeVisible();
   await modes.getByRole("button", { name: "Scene cuts", exact: true }).click();
   await expect(dialog.getByRole("button", { name: "Split clips", exact: true })).toBeVisible();
   await modes.getByRole("button", { name: "Black frames", exact: true }).click();
   await expect(dialog.getByText("1 selected", { exact: true })).toBeVisible();
   await remove.click();
   await expect(ranges).toHaveCount(1);
   expectClips(await copyCsv(page, app), [[0.52, 3]]);

   // The first clip no longer starts at zero, so chapters follow the combined export.
   await runCommand(app, "copyChapters");
   await expect(page.getByText("Copied 1 chapter timed for the combined export. YouTube needs at least 3, each 10 seconds or longer.")).toBeVisible();
   expect(await clipboard(app)).toBe("0:00 Clip 1\n");
});
