import { expect, it } from "vitest";
import { cutToClips } from "./waveform-cut";
import type { WaveformBand, WaveformView } from "./waveform-renderer";

const band = (from: number, to: number): WaveformBand => ({ id: `${from}`, from, to, left: 0, width: 0, corners: [0, 0], color: "white", fadeSeconds: 0 });
const picture = (...bands: WaveformBand[]): WaveformView => ({ start: 0, pixelsPerSecond: 10, width: 1000, height: 36, bands });
const window = { from: 0, pixelsPerSecond: 10, width: 1000 };
const cut = (shown: WaveformBand[], clips: WaveformBand[], view = window) => cutToClips(picture(...shown), { ...view, clips }, 1);

it("leaves a picture alone while every clip still covers its audio", () => {
   expect(cut([band(10, 20), band(30, 40)], [band(10, 20), band(30, 40)])).toBeNull();
   expect(cut([band(10, 20)], [band(5, 25)])).toBeNull();
   expect(cut([band(10, 40)], [band(10, 40)], { ...window, pixelsPerSecond: 25 })).toBeNull();
});

it("cuts a picture to a clip that shrank from either side", () => {
   expect(cut([band(10, 20)], [band(10, 18)])).toBe('path("M100 0H180A0 0 0 0 1 180 0V36A0 0 0 0 1 180 36H100A0 0 0 0 1 100 36V0A0 0 0 0 1 100 0Z")');
   expect(cut([band(10, 20)], [band(12, 20)])).toContain("M120 0H200");
});

it("hides the audio of a deleted clip and keeps the others", () => {
   expect(cut([band(10, 20), band(30, 40)], [band(30, 40)])).toContain("M300 0H400");
   expect(cut([band(10, 20)], [])).toBe("inset(50%)");
});

it("ignores audio outside the visible part of the timeline", () => {
   expect(cut([band(10, 20), band(130, 140)], [band(10, 20)])).toBeNull();
});
