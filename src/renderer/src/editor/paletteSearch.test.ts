import { describe, expect, it } from "vitest";
import { searchPalette } from "./paletteSearch";

const entries = [
   { label: "Zoom in", detail: "View" },
   { label: "Zoom out", detail: "View" },
   { label: "Split at playhead", detail: "Clips", keywords: "cut" },
   { label: "Previous cut", detail: "Clips" },
   { label: "Export frame…", detail: "File", keywords: "screenshot" },
   { label: "Export…", detail: "File" },
];
const labels = (query: string) => searchPalette(entries, query).map(({ entry }) => entry.label);

describe("palette search", () => {
   it("keeps the given order for an empty query", () => {
      expect(labels("  ")).toEqual(entries.map(({ label }) => label));
   });
   it("ranks label prefixes over word starts, keywords and groups", () => {
      expect(labels("cut")).toEqual(["Previous cut", "Split at playhead"]);
      expect(labels("exp")).toEqual(["Export frame…", "Export…"]);
      expect(labels("clips")).toEqual(["Split at playhead", "Previous cut"]);
   });
   it("needs every word to match", () => {
      expect(labels("export frame")).toEqual(["Export frame…"]);
      expect(labels("zoom sideways")).toEqual([]);
   });
   it("matches letters in order and highlights them", () => {
      expect(labels("zout")).toEqual(["Zoom out"]);
      expect(searchPalette(entries, "zout")[0]!.highlight).toEqual([0, 5, 6, 7]);
      expect(searchPalette(entries, "screen")[0]!.highlight).toEqual([]);
      expect(labels("zin")).toEqual(["Zoom in"]);
   });
   it("skips letters scattered inside words", () => {
      expect(labels("pcu")).toEqual(["Previous cut"]);
      expect(labels("rcu")).toEqual([]);
   });
});
