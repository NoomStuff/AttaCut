import type { Clip } from "../../../shared/types";
import { clipColorCount } from "../../../shared/defaults";

type Neighbour = Pick<Clip, "color"> | undefined;
/** Hands out the first free palette slot each time, skipping either neighbour's base colour. */
export function clipColors(clips: readonly Clip[]): (left?: Neighbour, right?: Neighbour) => number {
   const used = new Set(clips.map((clip) => clip.color));
   let free = 0;
   return (left, right) => {
      while (used.has(free)) free++;
      let color = free;
      const next = (neighbour: Neighbour) => neighbour && neighbour.color % clipColorCount === color % clipColorCount;
      while (used.has(color) || next(left) || next(right)) color++;
      used.add(color);
      return color;
   };
}

/** Each pass through the base palette shifts its hues enough to stay distinguishable from the pass before. */
export function clipColor(color: number): string {
   const baseIndex = color % clipColorCount;
   const base = `var(--clip-sequence-${baseIndex}, var(--clip-${baseIndex}))`;
   const cycle = Math.floor(color / clipColorCount);
   if (cycle === 0) return base;
   return `oklch(from ${base} l c calc(h + ${cycle * 20}))`;
}
