import { expect, it, vi } from "vitest";
import { drawWaveformDataBand as drawWaveformBand, fillWaveformData as fillWaveform } from "./waveform-data";
import type { WaveformData as Waveform } from "./waveform-data";

it("preserves the audio energy when folding square-root-scaled RMS", () => {
   const levels = [
      { rate: 1000, down: new Uint8Array(10), up: new Uint8Array(10), rms: new Uint8Array(10) },
      { rate: 100, down: new Uint8Array(1), up: new Uint8Array(1), rms: new Uint8Array(1) },
   ];
   fillWaveform(levels, 0, new Uint8Array([0, 255, 255]));
   // One loud millisecond followed by nine silent milliseconds has RMS 1/sqrt(10).
   expect(levels[1]!.rms[0]).toBe(Math.round(255 * Math.sqrt(1 / Math.sqrt(10))));
});

it("preserves RMS energy when a pixel spans loud and silent buckets", () => {
   const rectangles: number[][] = [];
   vi.stubGlobal(
      "Path2D",
      class {
         rect(...args: number[]) {
            rectangles.push(args);
         }
      }
   );
   const context = {
      clearRect: vi.fn(),
      fill: vi.fn(),
      createLinearGradient: () => ({ addColorStop: vi.fn() }),
      fillStyle: "",
      globalAlpha: 1,
   } as unknown as CanvasRenderingContext2D;
   const wave: Waveform = {
      filled: 1,
      levels: [{ rate: 1000, down: new Uint8Array(10), up: new Uint8Array(10), rms: new Uint8Array([255, 0, 0, 0, 0, 0, 0, 0, 0, 0]) }],
   };
   try {
      drawWaveformBand({ context, waveform: wave, from: 0, to: 0.01, width: 1, height: 20, color: "white", revealedSeconds: 0.01, fadeSeconds: 0 });
      expect(rectangles).toHaveLength(1);
      expect(rectangles[0]![3]).toBeCloseTo((Math.round(255 * Math.sqrt(1 / Math.sqrt(10))) / 255) * 20);
   } finally {
      vi.unstubAllGlobals();
   }
});
