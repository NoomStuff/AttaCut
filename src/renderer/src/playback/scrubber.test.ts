import { afterEach, describe, expect, it, vi } from "vitest";
import { AudioScrubber } from "./scrubber";
afterEach(() => {
   vi.unstubAllGlobals();
   vi.useRealTimers();
});

function audioHarness() {
   vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
   vi.stubGlobal("window", { clearTimeout, setTimeout });
   const voices: { start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> }[] = [];
   const ramps: ReturnType<typeof vi.fn>[] = [];
   vi.stubGlobal(
      "AudioContext",
      class {
         state = "running";
         get currentTime() {
            return performance.now() / 1000;
         }
         createBuffer = (channels: number, frames: number, rate: number) => ({
            numberOfChannels: channels,
            sampleRate: rate,
            duration: frames / rate,
            getChannelData: () => new Float32Array(frames),
         });
         createBufferSource = () => {
            const voice = { connect: () => ({ connect: () => {} }), start: vi.fn(), stop: vi.fn(), disconnect: vi.fn(), onended: null };
            voices.push(voice);
            return voice;
         };
         createGain = () => {
            const ramp = vi.fn();
            ramps.push(ramp);
            return { gain: { value: 1, cancelScheduledValues: vi.fn(), setValueAtTime: vi.fn(), linearRampToValueAtTime: ramp }, disconnect: vi.fn() };
         };
         close = async () => {};
      }
   );
   const scrubber = new AudioScrubber();
   return { scrubber, voices, ramps };
}

describe("scrub auditions", () => {
   it("auditions before an end cut, with a short attack and no audio beyond that cut", () => {
      const { scrubber, voices, ramps } = audioHarness();
      scrubber.setPcm(new ArrayBuffer(48000 * 2 * 2 * 31), 48000, 2);
      scrubber.scrub(30, 0.7, "end");
      const [, offset, duration] = voices[0]!.start.mock.calls[0]!;
      expect(offset).toBeCloseTo(29.84);
      expect(offset + duration).toBeCloseTo(30);
      expect(ramps[0]).toHaveBeenCalledWith(0.7, 0.005);
      expect(ramps[0]).toHaveBeenLastCalledWith(0, duration);
      scrubber.dispose();
   });
});
