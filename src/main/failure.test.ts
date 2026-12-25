import { expect, it } from "vitest";
import { appFailure } from "./failure";

it("preserves bounded diagnostics and prevents retrying an immutable plan after its source changed", () => {
   expect(appFailure(new Error("The original file changed. Reopen it before exporting."))).toMatchObject({ code: "source-changed", retryable: false });
   const disk = appFailure(Object.assign(new Error("Write failed"), { code: "ENOSPC" }));
   expect(disk).toMatchObject({ code: "disk-full", retryable: true, detail: "Write failed" });
   expect(JSON.parse(JSON.stringify(disk))).toEqual(disk);
   expect(appFailure(new Error("x".repeat(20000))).detail.length).toBe(12000);
});

it("names the file and its problem when a video cannot be opened, without raw engine text", () => {
   const opening = "/videos/clip.mp4";
   const missing = Object.assign(new Error("ENOENT: no such file or directory, stat '/videos/clip.mp4'"), { code: "ENOENT" });
   expect(appFailure(missing, { opening })).toMatchObject({ code: "source-moved", message: '"clip.mp4" was moved or changed and can\'t be found.' });
   expect(appFailure(new Error("moov atom not found"), { opening }).code).toBe("not-video");
   expect(appFailure(new Error("This file is not a video AttaCut can read."), { opening })).toMatchObject({
      code: "not-video",
      message: expect.stringMatching(/^"clip\.mp4" doesn't look like a working video\. It may be damaged, incomplete/),
   });
   expect(appFailure(new Error("Permission denied"), { opening }).message).toContain(process.platform === "win32" ? "open in another app" : "permission");
   expect(appFailure(new Error("This file is a still image, not a video."), { opening }).code).toBe("still-image");
   expect(appFailure(new Error("The media engine could not start: spawn attacut-media ENOENT"), { opening })).toMatchObject({
      code: "engine",
      message: expect.not.stringContaining("ENOENT"),
   });
   expect(appFailure(new Error("Invalid data found when processing input"), { output: opening }).code).toBe("unknown");
   const checked = "The exported frame count does not match the selected clips. No output was published.";
   expect(appFailure(new Error(checked), { output: opening })).toMatchObject({ message: expect.stringContaining("nothing was saved"), detail: checked });
});
