import { afterEach, expect, it, vi } from "vitest";
import { AudioFeed, audioRate } from "./audioFeed";

afterEach(() => vi.unstubAllGlobals());

function chunk(frames: number): Uint8Array {
   const meta = new TextEncoder().encode('{"channels":1}');
   const bytes = new Uint8Array(8 + meta.length + frames * 4);
   const view = new DataView(bytes.buffer);
   view.setUint32(0, meta.length, true);
   view.setUint32(4, frames * 4, true);
   bytes.set(meta, 8);
   return bytes;
}

it("plays audio that arrived before the start back to back from the start", async () => {
   const starts: number[] = [];
   const gain = { value: 1, setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn(), cancelScheduledValues: vi.fn() };
   const context = {
      currentTime: 0,
      createGain: () => ({ gain, connect: vi.fn(), disconnect: vi.fn() }),
      createBuffer: (_channels: number, length: number) => ({ length, duration: length / audioRate, getChannelData: () => new Float32Array(length) }),
      createBufferSource: () => ({ connect: vi.fn(), start: (at: number) => starts.push(at), stop: vi.fn() }),
   };
   const lengths = [4800, 9600, 2400];
   const body = new ReadableStream<Uint8Array>({
      start(controller) {
         for (const length of lengths) controller.enqueue(chunk(length));
         controller.close();
      },
   });
   vi.stubGlobal("fetch", async () => new Response(body));
   const feed = await new Promise<AudioFeed>((resolve) => {
      const feed: AudioFeed = new AudioFeed({
         url: "media://audio/test",
         context: context as unknown as AudioContext,
         output: {} as AudioNode,
         onChange: () => {
            if (feed.done) resolve(feed);
         },
      });
   });
   feed.begin(1);
   expect(starts.map((at) => +at.toFixed(6))).toEqual([1, 1.1, 1.3]);
   expect(feed.bufferedUntil).toBeCloseTo(1.35);
});
