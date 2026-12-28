import { expect, it } from "vitest";
import { endCardStart, type SmallFrame } from "./end-card";

type Paint = (x: number, y: number, time: number) => readonly [number, number, number];
const rate = 30;
const cut = 1.5;
/** Shows the clip until 1.5 seconds, then the ending. */
function video(ending: Paint, seconds = 4, clip: Paint = (x, y, time) => [(x * 8 + time * 90) % 256, y * 8, 180]): SmallFrame[] {
   return Array.from({ length: Math.round((cut + seconds) * rate) }, (_, index) => {
      const time = index / rate;
      const paint = time < cut ? clip : ending;
      const pixels = new Uint8Array(32 * 32 * 3);
      for (let at = 0; at < 32 * 32; at++) pixels.set(paint(at % 32, Math.floor(at / 32), time), at * 3);
      return { time, pixels };
   });
}
const found = (frames: SmallFrame[]) => endCardStart(frames)?.time ?? null;

const navy = [13, 14, 25] as const;
const white = [240, 240, 240] as const;
const logo = (x: number, y: number) => x > 12 && x < 19 && y > 12 && y < 19;
const page =
   (background: readonly [number, number, number]): Paint =>
   (x, y) =>
      logo(x, y) ? white : background;
const still = (x: number, y: number): [number, number, number] => [x * 8, y * 8, 180];
const dimmed =
   (dim: number): Paint =>
   (x, y) =>
      logo(x, y) ? white : (still(x, y).map((value) => Math.round(value * dim)) as [number, number, number]);

it("finds a navy page from its first frame, with the bar that sweeps across it", () => {
   const sweep: Paint = (x, y, time) => (time < cut + 0.3 && time > cut + 0.1 && y > 17 && y < 21 ? [250, 40, 80] : page(navy)(x, y, time));
   expect(found(video(sweep))).toBe(cut);
   // The avatar version is shorter and has a logo on its bottom edge.
   expect(found(video((x, y, time) => (y > 29 && x > 12 && x < 19 ? white : page(navy)(x, y, time)), 2))).toBe(cut);
});

it("includes the fade of a page that arrives from black, but not black the clip ends on", () => {
   const fade: Paint = (x, y, time) => {
      const shown = Math.min(1, (time - cut) / 0.5);
      return page(navy)(x, y, time).map((value) => Math.round(value * shown)) as [number, number, number];
   };
   expect(found(video(fade, 2.5))).toBe(cut);
   expect(found(video((x, y, time) => (time < cut + 0.5 ? [0, 0, 0] : page(navy)(x, y, time)), 4.5))).toBe(cut + 0.5);
});

it("finds the few frames of a page that an earlier trim left behind", () => {
   expect(found(video(page(navy), 0.5))).toBe(cut);
   expect(found(video(page(navy), 1 / rate))).toBe(cut);
});

/** CapCut's logo at the brightness it has a moment after it appears. */
const growing =
   (grown: (seconds: number) => number): Paint =>
   (x, y, time) => {
      const value = logo(x, y) ? Math.round(240 * grown(time - cut - 2 / rate)) : 0;
      return [value, value, value];
   };
const steps = [0.09, 0.2, 0.32, 0.36, 0.53, 0.65, 0.73, 0.77, 0.8, 0.84, 0.85, 0.86, 0.87, 0.9, 0.92, 0.94];
const capcut = growing((seconds) => (seconds < -0.001 ? 0 : (steps[Math.round(seconds * rate)] ?? 1)));

it("finds CapCut's logo by the way it is drawn, with its black opening", () => {
   expect(found(video(capcut, 2 + 1 / rate))).toBe(cut);
});

it("finds a dimmed freeze of the last frame, with a black frame in between or not", () => {
   expect(found(video(dimmed(0.24), 4, still))).toBe(cut);
   expect(found(video((x, y, time) => (time < cut + 0.02 ? [0, 0, 0] : dimmed(0.24)(x, y, time)), 4, still))).toBe(cut);
});

it.each<[string, SmallFrame[]]>([
   ["a black ending", video(() => [0, 0, 0])],
   ["a fade to black", video((x, y, time) => still(x, y).map((value) => value * Math.max(0, 1 - (time - cut) / 2)) as [number, number, number], 4, still)],
   ["white text on black", video(page([0, 0, 0]))],
   ["rolling credits", video((x, y, time) => (x > 8 && x < 24 && Math.floor(y + time * 6) % 4 === 0 ? white : [0, 0, 0]))],
   ["a still picture after a cut", video(still)],
   ["a dark blue scene", video((x, y, time) => [10, 14, 25 + ((x + y + Math.floor(time * 10)) % 24)])],
   ["an empty navy screen", video(() => navy)],
   ["a page in another dark blue", video(page([10, 20, 45]))],
   ["a pause menu over half the brightness", video(dimmed(0.5), 4, still)],
   ["a pause menu wider than a logo", video((x, y, time) => (y > 6 && y < 26 && y % 3 === 0 ? white : dimmed(0.24)(x, y, time)), 4, still)],
   ["a dimmed scene that keeps moving", video((x, y, time) => dimmed(0.24)((x + Math.floor(time * 8)) % 32, y, time), 4, still)],
   ["a page that stays for ten seconds", video(page(navy), 10)],
   ["a flash of navy without a logo", video(() => navy, 0.2)],
   ["a navy page that a dark scene fades into", video(page(navy), 0.3, () => [12, 12, 20])],
   [
      "a white logo on black that is there at once",
      video(
         growing((seconds) => (seconds < -0.001 ? 0 : 1)),
         2 + 1 / rate
      ),
   ],
   [
      "a white title that fades in on black",
      video(
         growing((seconds) => Math.max(0, Math.min(1, seconds))),
         2 + 1 / rate
      ),
   ],
   ["CapCut's animation held for longer", video(capcut, 3.5)],
   ["a video that is only the page", video(page(navy), 3, page(navy))],
])("leaves %s alone", (_, frames) => {
   expect(found(frames)).toBeNull();
});
