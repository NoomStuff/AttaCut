import { describe, expect, it } from "vitest";
import { applyNamePattern, duplicateNames, filenameError, outputFilename } from "./filename";

describe("filenameError", () => {
   it.each(["a/b", "CON", ""])("rejects an unusable name without rewriting it: %j", (name) => {
      expect(filenameError(name, ".mp4")).not.toBeNull();
   });
   it("measures the complete filename in bytes as well as UTF-16 units", () => {
      expect(filenameError("a".repeat(251), ".mp4")).toBeNull();
      expect(filenameError(`${"a".repeat(251)}.MP4`, ".mp4")).toBeNull();
      expect(filenameError("a".repeat(252), ".mp4")).toMatch(/too long/);
      expect(filenameError("猫".repeat(84), ".mp4")).toMatch(/too long/);
      expect(filenameError("Summer's clip (2) 猫", ".mkv")).toBeNull();
   });
});

describe("outputFilename", () => {
   it("writes the normalized name with the extension added once", () => {
      expect(outputFilename("clip ", ".mp4")).toBe("clip.mp4");
      expect(outputFilename("clip.MP4.", ".mp4")).toBe("clip.MP4");
   });
});

describe("applyNamePattern", () => {
   const context = { source: "recording", index: 1, count: 12, start: 83.25, end: 95.5, total: 325.75, date: new Date("2026-10-03T12:00:00") };
   it("expands every token", () => {
      expect(applyNamePattern("{source} ({n})", context)).toBe("recording (2)");
      expect(applyNamePattern("{source} ({n})", { ...context, index: 8 })).toBe("recording (9)");
      expect(applyNamePattern("{source} ({n} of {count})", context)).toBe("recording (2 of 12)");
      expect(applyNamePattern("{source} {start}-{end}", context)).toBe("recording 01-23.250-01-35.500");
      expect(applyNamePattern("{source} ({duration})", context)).toBe("recording (00-12.250)");
      expect(applyNamePattern("{source} ({total})", context)).toBe("recording (05-25.750)");
      expect(applyNamePattern("{source} ({date})", context)).toBe("recording (2026-10-03)");
   });

   it("sanitizes the source name, which the user did not type", () => {
      expect(applyNamePattern("{source} ({n})", { ...context, source: "game: round?" })).toBe("game_ round_ (2)");
   });

   it("keeps dollar signs and braces in the source name as they are", () => {
      expect(applyNamePattern("{source} ({n})", { ...context, source: "$$ money $& {n}" })).toBe("$$ money $& {n} (2)");
   });

   it("shortens a long source name enough to save the file", () => {
      for (const source of ["猫".repeat(100), "😀".repeat(80), "a".repeat(255)])
         expect(filenameError(applyNamePattern("{source} {start}-{end}", { ...context, source }), ".webm")).toBeNull();
      expect(applyNamePattern("{source}", { ...context, source: "😀".repeat(80) })).toBe("😀".repeat(50));
   });
});

describe("duplicateNames", () => {
   it("flags names that repeat, compared the way file systems do", () => {
      expect(duplicateNames(["clip (1)", "clip (2)", "clip (1)"])).toEqual(new Set(["clip (1)"]));
      expect(duplicateNames(["Clip A", "clip a"])).toEqual(new Set(["clip a"]));
      expect(duplicateNames(["one", "two"])).toEqual(new Set());
      expect(duplicateNames([])).toEqual(new Set());
   });
});
