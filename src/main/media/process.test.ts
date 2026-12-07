import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { runMedia } from "./process.ts";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

function childProcess() {
   const child = Object.assign(new EventEmitter(), {
      pid: 123,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(() => true),
   });
   vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
   return child;
}

it("waits for the last asynchronous consumer and rejects its failure", async () => {
   const child = childProcess();
   let fail!: (error: Error) => void;
   const pending = runMedia("ffmpeg", [], {
      onBytes: () =>
         new Promise((_resolve, reject) => {
            fail = reject;
         }),
   });
   const rejected = expect(pending).rejects.toThrow("Invalid PCM");
   child.stdout.write(Buffer.from([1]));
   child.emit("close", 0);
   fail(new Error("Invalid PCM"));
   await rejected;
});
