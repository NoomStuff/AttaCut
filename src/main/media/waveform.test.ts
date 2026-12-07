import { describe, expect, it } from "vitest";
import { WaveformEncoder } from "./waveform-encoder";

function pcm(values: number[]): Uint8Array {
   const bytes = new Uint8Array(values.length * 2);
   const view = new DataView(bytes.buffer);
   values.forEach((value, index) => view.setInt16(index * 2, value, true));
   return bytes;
}
const scale = (amplitude: number) => Math.round(Math.sqrt(amplitude / 32768) * 255);

describe("waveform encoding", () => {
   it("keeps the min, max, and RMS of each bucket as an interleaved triple", () => {
      const encoder = new WaveformEncoder();
      const samples = new Array(16).fill(0);
      samples[3] = -24000;
      samples[10] = 12000;
      encoder.push(pcm(samples));
      encoder.finish();
      const { peaks } = encoder.take();
      expect(peaks).toHaveLength(3);
      expect(peaks[0]).toBe(scale(24000));
      expect(peaks[1]).toBe(scale(12000));
      const rootMeanSquare = Math.sqrt((24000 ** 2 + 12000 ** 2) / 16);
      expect(peaks[2]).toBe(scale(rootMeanSquare));
   });

   it("reassembles samples split across chunk boundaries", () => {
      const whole = new WaveformEncoder();
      const split = new WaveformEncoder();
      const samples = new Array(32).fill(0);
      samples[5] = -20000;
      samples[20] = 9000;
      const bytes = pcm(samples);
      whole.push(bytes);
      whole.finish();
      for (let index = 0; index < bytes.length; index++) split.push(bytes.subarray(index, index + 1));
      split.finish();
      expect(split.take()).toEqual(whole.take());
   });

   it("flushes a trailing partial bucket over the samples it received", () => {
      const encoder = new WaveformEncoder();
      encoder.push(pcm([100, -200, 300]));
      encoder.finish();
      const rootMeanSquare = Math.sqrt((100 ** 2 + 200 ** 2 + 300 ** 2) / 3);
      expect(encoder.take().peaks).toEqual(new Uint8Array([scale(200), scale(300), scale(rootMeanSquare)]));
   });
});
