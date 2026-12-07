import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppLog } from "./app-log";

const folders: string[] = [];
afterEach(async () => {
   await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});
async function folder() {
   const directory = await mkdtemp(join(tmpdir(), "attacut-log-"));
   folders.push(directory);
   return directory;
}

describe("PathScrubber", () => {
   it("scrubs before a line reaches the log", async () => {
      const directory = await folder();
      const log = new AppLog({ directory, version: "1.0.0" });
      log.paths.add("/srv/media/secret-name.mov", "video");
      log.log("ffmpeg: /srv/media/secret-name.mov: Invalid data");
      await log.flush();
      const text = await readFile(join(directory, "app.log"), "utf8");
      expect(text).toContain("ffmpeg: <video>.mov: Invalid data");
      expect(text).not.toContain("secret-name");
   });
});
