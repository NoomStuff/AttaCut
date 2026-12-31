import { secondsAt } from "../../shared/media";
import { mediaCore } from "./core";
import { frameIndex, readPath, type ProbedSource } from "./probe";

/** One frame squashed to 32x32 RGB, as detect.c writes it. */
export interface SmallFrame {
   time: number;
   pixels: Uint8Array;
}
type Color = readonly [number, number, number];

/** Results are kept between sessions. Raise this when a change here or in detect.c can find other cards, so every file is looked at again. */
export const endCardRules = 1;

const size = 32;
const frameBytes = 8 + size * size * 3;
/** Long enough for the longest card and some of the clip before it. */
const tailSeconds = 5.5;
/** Files with rare keyframes would decode far more than the ending. */
const longestLead = 20;
/** The avatar page lasts about 2 seconds and the others 4. People also save clips someone already trimmed partway into a card. */
const cardSeconds = {
   navy: { shortest: 1.5, longest: 4.6 },
   sliver: { shortest: 0, longest: 1.5 },
   freeze: { shortest: 3.5, longest: 4.6 },
   capcut: { shortest: 1.9, longest: 2.2 },
};

const offsets = Array.from({ length: size * size }, (_, index) => ({ at: index * 3, x: index % size, y: Math.floor(index / size) }));
const area = (inside: (x: number, y: number) => boolean) => offsets.filter(({ x, y }) => inside(x, y)).map(({ at }) => at);
const sides = area((x) => x < 3 || x >= size - 3);
/** Where every logo and name sits. */
const middle = area((x, y) => Math.max(Math.abs(x - 15.5), Math.abs(y - 15.5)) < 8);
const surround = area((x, y) => Math.max(Math.abs(x - 15.5), Math.abs(y - 15.5)) > 8);
const everywhere = area(() => true);

const channels = [0, 1, 2] as const;
const peak = ({ pixels }: SmallFrame, area: number[]) => area.reduce((most, at) => Math.max(most, pixels[at]!, pixels[at + 1]!, pixels[at + 2]!), 0);
/** How much of an area lies within 8 levels of a color. */
const share = ({ pixels }: SmallFrame, area: number[], color: Color) =>
   area.filter((at) => channels.every((channel) => Math.abs(pixels[at + channel]! - color[channel]) <= 8)).length / area.length;
/** The mean difference between two frames around the logo, with the first one dimmed. */
const surroundDifference = (from: SmallFrame, to: SmallFrame, dim = 1) =>
   surround.reduce(
      (sum, at) => channels.reduce<number>((total, channel) => total + Math.abs(from.pixels[at + channel]! * dim - to.pixels[at + channel]!), sum),
      0
   ) /
   (surround.length * 3);

const navy: Color = [13, 14, 25];

/** TikTok adds a navy page. It cuts in hard and sweeps a colored bar across, or it fades in from black. */
function navyPage(frames: SmallFrame[]): number | null {
   const last = frames.length - 1;
   if (share(frames[last]!, sides, navy) < 0.98 || peak(frames[last]!, middle) < 120) return null;
   let start = last;
   while (start > 0 && share(frames[start - 1]!, sides, navy) > 0.75) start--;
   let faded = start;
   while (faded > 0 && peak(frames[faded - 1]!, sides) <= navy[2] + 8 && peak(frames[faded - 1]!, middle) > 5) faded--;
   const fading = frames.slice(faded, start).some((frame) => peak(frame, sides) > 5);
   if (!fading) return start;
   // The fade opens on one black frame.
   return faded > 0 && peak(frames[faded - 1]!, middle) <= 5 ? faded - 1 : faded;
}

/** The few frames of a TikTok page that a trim by hand left behind. Without its length as proof, the page has to be plainer and cut in hard. */
function navySliver(frames: SmallFrame[]): number | null {
   const last = frames.length - 1;
   const isPage = (frame: SmallFrame) => share(frame, sides, navy) >= 0.98 && share(frame, everywhere, navy) > 0.8 && peak(frame, middle) >= 200;
   let start = frames.length;
   while (start > 0 && isPage(frames[start - 1]!)) start--;
   return start > 0 && start <= last && share(frames[start - 1]!, sides, navy) < 0.25 && peak(frames[start - 1]!, everywhere) > 60 ? start : null;
}

/** How much of CapCut's logo is drawn, by seconds since its first visible frame. Every export plays the same animation. */
const capcutInk = [
   [0, 0.09],
   [0.1, 0.36],
   [0.2, 0.73],
   [0.3, 0.84],
   [0.4, 0.87],
   [0.5, 0.94],
   [0.7, 0.99],
   [1, 1],
   [1.5, 1],
   [1.9, 1],
] as const;

/** CapCut cuts to black and draws its white logo. The way the logo grows tells it apart from credits and captions on black. */
function capcutLogo(frames: SmallFrame[]): number | null {
   const last = frames.length - 1;
   const black = 16;
   const inks = frames.map(({ pixels }) =>
      everywhere.reduce((sum, at) => {
         const light = Math.max(pixels[at]!, pixels[at + 1]!, pixels[at + 2]!);
         return light > black ? sum + light : sum;
      }, 0)
   );
   const full = inks[last]!;
   if (!full || peak(frames[last]!, surround) > black) return null;
   let first = last;
   while (first > 0 && inks[first - 1]! > 0 && peak(frames[first - 1]!, surround) <= black) first--;
   const drawnAt = (time: number) => {
      const next = frames.findIndex((frame) => frame.time >= time);
      if (next <= 0) return inks[next === 0 ? 0 : last]! / full;
      const [before, after] = [frames[next - 1]!.time, frames[next]!.time];
      return (inks[next - 1]! + ((inks[next]! - inks[next - 1]!) * (time - before)) / (after - before)) / full;
   };
   if (capcutInk.some(([seconds, ink]) => Math.abs(drawnAt(frames[first]!.time + seconds) - ink) > 0.15)) return null;
   // The page opens on two or three black frames. Any black before those belongs to the clip.
   let start = first;
   while (start > 0 && !inks[start - 1] && frames[first]!.time - frames[start - 1]!.time < 0.11) start--;
   return start < first ? start : null;
}

/** Instagram freezes the last frame at about a quarter of its brightness, with its logo in the middle. */
function dimmedFreeze(frames: SmallFrame[]): number | null {
   const last = frames.at(-1)!;
   let start = frames.length - 1;
   while (start > 0 && surroundDifference(frames[start - 1]!, last) < 3) start--;
   const card = frames[start]!;
   if (peak(last, middle) < peak(last, surround)) return null;
   for (let index = start - 1; index >= Math.max(0, start - 3); index--) {
      const before = frames[index]!;
      let [product, power] = [0, 0];
      for (const at of surround)
         for (const channel of channels) {
            product += before.pixels[at + channel]! * card.pixels[at + channel]!;
            power += before.pixels[at + channel]! ** 2;
         }
      // Some files have a black frame between the clip and the card.
      if (peak(before, surround) <= 5) continue;
      const dim = product / power;
      const bright = Math.sqrt(power / (surround.length * 3)) > 20;
      return bright && dim > 0.19 && dim < 0.3 && surroundDifference(before, card, dim) < 3.5 ? index + 1 : null;
   }
   return null;
}

/** The first frame of a branded page that an app added after the clip, or null. `frames` run to the end of the video. */
export function endCardStart(frames: SmallFrame[]): SmallFrame | null {
   if (frames.length < 2) return null;
   for (const [index, limits] of [
      [navyPage(frames), cardSeconds.navy],
      [navySliver(frames), cardSeconds.sliver],
      [dimmedFreeze(frames), cardSeconds.freeze],
      [capcutLogo(frames), cardSeconds.capcut],
   ] as const) {
      // A card needs a clip before it.
      if (!index) continue;
      const length = frames.at(-1)!.time - frames[index]!.time;
      if (length >= limits.shortest && length <= limits.longest) return frames[index]!;
   }
   return null;
}

async function framesFrom(source: ProbedSource, ticks: number, signal: AbortSignal): Promise<SmallFrame[]> {
   const parts: Buffer[] = [];
   await mediaCore.call(
      "detect",
      { path: readPath(source), kind: "tail", from: ticks + source.clock.origin },
      { signal, onChunk: ({ data }) => parts.push(data) }
   );
   const data = Buffer.concat(parts);
   return Array.from({ length: data.length / frameBytes }, (_, index) => {
      const at = index * frameBytes;
      return { time: secondsAt(source.clock, data.readDoubleLE(at) - source.clock.origin), pixels: data.subarray(at + 8, at + frameBytes) };
   });
}

/** Where a branded end card starts, on a source frame. Reads one frame first, which rules out most videos. */
export async function detectEndCard(source: ProbedSource, signal: AbortSignal): Promise<number | null> {
   const { frames, keys } = await frameIndex(source, signal);
   const last = frames.at(-1);
   if (last === undefined || source.duration <= cardSeconds.navy.shortest) return null;
   const from = Math.max(frames[0]!, last - Math.round((tailSeconds * source.clock.den) / source.clock.num));
   const key = keys.findLast((ticks) => ticks <= from) ?? frames[0]!;
   if (secondsAt(source.clock, from - key) > longestLead) return null;
   const [ending] = await framesFrom(source, last, signal);
   // Every card is dark at its sides. A file can list a last frame that never shows, which says nothing about its ending.
   if (ending && peak(ending, sides) > 90) return null;
   return endCardStart(await framesFrom(source, from, signal))?.time ?? null;
}
