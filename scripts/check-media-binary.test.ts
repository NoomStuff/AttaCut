import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { checkMediaBinary } from "./check-media-binary.ts";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));
const exec = vi.mocked(execFileSync);

afterEach(() => {
   vi.unstubAllGlobals();
   vi.resetAllMocks();
});

function host(platform: string, arch = "x64"): void {
   vi.stubGlobal("process", { ...process, platform, arch });
}

describe("portable media binaries", () => {
   it("accepts static Linux binaries", () => {
      host("linux");
      exec.mockReturnValueOnce("ELF 64-bit LSB executable, x86-64").mockReturnValueOnce("There is no dynamic section in this file.");
      expect(() => checkMediaBinary("/ffmpeg")).not.toThrow();
   });

   it("rejects Linux non-system dependency", () => {
      host("linux");
      exec
         .mockReturnValueOnce("ELF 64-bit LSB executable, x86-64")
         .mockReturnValueOnce("0x01 (NEEDED) Shared library: [libc.so.6]\n0x01 (NEEDED) Shared library: [libavcodec.so]");
      expect(() => checkMediaBinary("/ffmpeg")).toThrow("static Linux builds");
   });

   it("accepts macOS system libraries", () => {
      host("darwin", "arm64");
      exec
         .mockReturnValueOnce("Mach-O 64-bit executable arm64")
         .mockReturnValueOnce(
            "/ffmpeg:\n\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0)\n\t/System/Library/Frameworks/CoreFoundation.framework/Versions/A/CoreFoundation (compatibility version 150.0.0)"
         );
      expect(() => checkMediaBinary("/ffmpeg")).not.toThrow();
   });

   it("rejects macOS non-system dependency", () => {
      host("darwin");
      exec
         .mockReturnValueOnce("Mach-O 64-bit executable x86_64")
         .mockReturnValueOnce("/ffmpeg:\n\t/opt/homebrew/lib/libavcodec.dylib (compatibility version 1.0.0)");
      expect(() => checkMediaBinary("/ffmpeg")).toThrow("standalone macOS");
   });

   it("rejects a mismatched binary", () => {
      host("linux");
      exec.mockReturnValueOnce("Mach-O 64-bit executable x86_64");
      expect(() => checkMediaBinary("/ffmpeg")).toThrow("linux x64 executable");
   });
});
