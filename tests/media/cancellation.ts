import assert from "node:assert/strict";
import { mkdtemp, readdir, writeFile, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { ExportService } from "../../src/main/exports.ts";
import { probeSource } from "../../src/main/media/probe.ts";

const source = await probeSource(resolve("work/fixture.mp4"));
const directory = await mkdtemp(resolve("work/job-test-"));
let cancelOnProgress = true;
const service = new ExportService((job) => {
   if (cancelOnProgress && job.items.some((item) => item.stage === "encoding" && item.progress > 0)) {
      cancelOnProgress = false;
      service.cancel();
   }
});
const plan = await service.plan(source, {
   sourceId: source.id,
   directory,
   items: [
      { name: "first", clip: { id: "one", color: 0, start: 1.3, end: 14.7 } },
      { name: "second", clip: { id: "two", color: 1, start: 3.1, end: 6.3 } },
   ],
});
const job = service.start(plan.id);

await service.waitForIdle();
assert.equal(cancelOnProgress, false, "Cancellation was triggered by real encoder progress");
assert.ok(service.current!.items.every((item) => item.status === "cancelled"));
assert.deepEqual(await readdir(directory), [], "Cancellation removes unfinished files");
// A file appearing after planning must survive the attempted export.
await writeFile(plan.items[0]!.outputPath, "existing file");
service.retry(job.id);
await service.waitForIdle();
assert.equal(service.current!.items[0]!.status, "failed");
assert.equal(service.current!.items[1]!.status, "completed");
assert.equal(await readFile(plan.items[0]!.outputPath, "utf8"), "existing file");
const finalNames = await readdir(directory);
assert.equal(finalNames.length, 2);
assert.ok(!finalNames.some((name) => name.startsWith(".attacut-")));
console.log("Export cancellation passed: cleanup, retry, and a file appearing after planning survives.");
