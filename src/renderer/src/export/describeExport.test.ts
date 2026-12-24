import { expect, it } from "vitest";
import type { CutReport } from "../../../shared/types";
import { describeExport, describeLeftOutAudio } from "./describeExport";

const source = { duration: 60, streams: [] } as unknown as Parameters<typeof describeExport>[0]["source"];
const clip = { id: "a", start: 10, end: 30, color: 0 };
const report = (overrides: Partial<CutReport> = {}) => ({ clip, method: "copy", encodedSeconds: 0, ...overrides }) as CutReport;
const describe = (reports: CutReport[], lossless = false, leftOutAudio: string | null = null) =>
   describeExport({ source, clips: [clip], reports, lossless, leftOutAudio });

it("says how much is re-encoded and warns once that is most of the clip", () => {
   expect(describe([report()])).toMatchObject({ tone: "info", text: "Exporting losslessly." });
   expect(describe([report({ encodedSeconds: 1.5 })])).toMatchObject({ tone: "info", text: "~1.5 seconds near your cuts may be re-encoded." });
   expect(describe([report({ encodedSeconds: 15 })])).toMatchObject({ tone: "warning", topic: "export" });
});

it("tells when lossless cuts keep more than the selection", () => {
   expect(describe([report({ clip: { ...clip, start: 8 } })], true).changes).toBe("To avoid re-encoding, the export adds 2.0 s around your cuts.");
});

it("calls a full copy unchanged", () => {
   expect(describe([report({ clip: { ...clip, start: 0, end: 60 } })]).text).toBe("Exporting the video unchanged.");
});

it("says which audio is left out", () => {
   expect(describeLeftOutAudio(3, 3)).toBeNull();
   expect(describeLeftOutAudio(0, 0)).toBeNull();
   expect(describeLeftOutAudio(1, 0)).toBe("The export has no sound.");
   const whole = report({ clip: { ...clip, start: 0, end: 60 } });
   expect(describe([whole], false, describeLeftOutAudio(3, 1))).toMatchObject({
      text: "Exporting losslessly.",
      changes: "Leaves out 2 of 3 audio tracks.",
      topic: "export",
   });
});

it("leads with the reason when a clip cannot be exported", () => {
   expect(describe([report(), report({ method: "unsupported", message: "No." })])).toMatchObject({ tone: "problem", text: "No.", changes: "" });
});
