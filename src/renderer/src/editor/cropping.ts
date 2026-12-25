import type { CSSProperties } from "react";
import { fitCrop, minCrop } from "../../../shared/crop";
import type { Crop } from "../../../shared/editing";
import { primaryVideo } from "../../../shared/media";
import type { MediaSource, MediaStream } from "../../../shared/media";
import { clamp } from "../../../shared/time";
import { stageShape } from "../playback/stage";
import type { Size } from "../playback/stage";

export interface Box extends Size {
   x: number;
   y: number;
}
/** What is being dragged: the whole rectangle, or the sides it names. */
export type Grip = "move" | "n" | "e" | "s" | "w" | "nw" | "ne" | "se" | "sw";

const ratios = [
   [1, 1],
   [4, 3],
   [3, 2],
   [16, 9],
   [21, 9],
   [5, 4],
].flatMap(([a = 1, b = 1]) =>
   a === b
      ? [{ label: "1:1", value: 1 }]
      : [
           { label: `${a}:${b}`, value: a / b },
           { label: `${b}:${a}`, value: b / a },
        ]
);

export const wholePicture = ({ width, height }: Size): Crop => ({ x: 0, y: 0, width, height });

/** Turns a rectangle given in fractions of its picture along with that picture, clockwise. */
function turned({ x, y, width, height }: Box, degrees: number): Box {
   if (degrees === 90) return { x: 1 - y - height, y: x, width: height, height: width };
   if (degrees === 180) return { x: 1 - x - width, y: 1 - y - height, width, height };
   if (degrees === 270) return { x: y, y: 1 - x - width, width: height, height: width };
   return { x, y, width, height };
}
const scaled = (box: Box, { width, height }: Size): Box => ({ x: box.x * width, y: box.y * height, width: box.width * width, height: box.height * height });
const fraction = ({ width, height }: Size): Size => ({ width: 1 / width, height: 1 / height });

/** Where a crop sits on the upright picture, in fractions of it. */
export function uprightCrop(video: MediaStream, crop: Crop): Box {
   return turned(scaled(crop, fraction(video)), stageShape(video).turn);
}
/** The crop closest to a rectangle drawn on the stage. */
export function cropFromStage(video: MediaStream, box: Box): Crop {
   const shape = stageShape(video);
   const stored = scaled(turned(scaled(box, fraction(shape)), (360 - shape.turn) % 360), video);
   return fitCrop(video, stored) ?? wholePicture(video);
}
/** The crop's size as it plays, turned upright. */
export function cropSize(video: MediaStream, crop: Crop): Size {
   return stageShape(video).turn % 180 ? { width: crop.height, height: crop.width } : { width: crop.width, height: crop.height };
}

/** The part of the stage's picture a crop keeps, in fractions of it. */
export function stageCrop(source: MediaSource | null, crop: Crop | undefined): Box | undefined {
   const video = source && primaryVideo(source);
   return crop && video ? uprightCrop(video, crop) : undefined;
}
/** Shows only the cropped part of every picture on the stage. */
export function cropStyle(source: MediaSource, crop: Crop | undefined): CSSProperties | undefined {
   const area = stageCrop(source, crop);
   if (!area) return undefined;
   const shape = stageShape(primaryVideo(source)!);
   const { x, y, width, height } = area;
   const sides = [y, 1 - x - width, 1 - y - height, x].map((side) => `${Math.max(0, side) * 100}%`);
   return { "--crop": `inset(${sides.join(" ")})`, "--crop-ratio": (width * shape.width) / (height * shape.height) } as CSSProperties;
}

/** The common ratio a rectangle has, allowing for rounding to whole pixels. */
export function ratioLabel(box: Size, picture: Size): string | null {
   const step = Math.max(2, picture.width / 960);
   const found = ratios.find(({ value }) => Math.abs(box.width - box.height * value) <= step * Math.max(1, value));
   return found?.label ?? null;
}

/**
 * Moves the gripped sides by a distance. `reach` is how close a drag has to come to a common ratio or the center to snap
 * to it, and `lock` keeps the ratio the rectangle had.
 */
export function dragBox(from: Box, grip: Grip, by: { x: number; y: number }, picture: Size, reach: number, lock = false): Box {
   if (grip === "move") {
      const slide = (start: number, length: number, size: number) => {
         const center = (size - length) / 2;
         const to = clamp(start, 0, size - length);
         return Math.abs(to - center) < reach ? center : to;
      };
      return { ...from, x: slide(from.x + by.x, from.width, picture.width), y: slide(from.y + by.y, from.height, picture.height) };
   }
   const [west, north] = [grip.includes("w"), grip.includes("n")];
   const [across, down] = [west || grip.includes("e"), north || grip.includes("s")];
   const most = {
      width: across ? (west ? from.x + from.width : picture.width - from.x) : from.width,
      height: down ? (north ? from.y + from.height : picture.height - from.y) : from.height,
   };
   const drawn = {
      width: clamp(from.width + (across ? (west ? -by.x : by.x) : 0), Math.min(minCrop, most.width), most.width),
      height: clamp(from.height + (down ? (north ? -by.y : by.y) : 0), Math.min(minCrop, most.height), most.height),
   };
   const { width, height } = withRatio(drawn, most, { across, down }, picture, reach, lock ? from.width / from.height : null);
   return { x: west ? from.x + from.width - width : from.x, y: north ? from.y + from.height - height : from.y, width, height };
}

function withRatio(drawn: Size, most: Size, { across, down }: { across: boolean; down: boolean }, picture: Size, reach: number, locked: number | null): Size {
   const corner = across && down;
   const nearest = (ratio: number): Size => {
      if (!corner) return across ? { width: drawn.height * ratio, height: drawn.height } : { width: drawn.width, height: drawn.width / ratio };
      const height = (drawn.width * ratio + drawn.height) / (ratio * ratio + 1);
      const fit = Math.min(1, most.width / (height * ratio), most.height / height);
      return { width: height * ratio * fit, height: height * fit };
   };
   if (locked && corner) return nearest(locked);
   // A side pushed against the edge of the picture stays there.
   if ((!across || drawn.width === most.width) && (!down || drawn.height === most.height)) return drawn;
   let best = drawn;
   let distance = reach;
   for (const ratio of [picture.width / picture.height, ...ratios.map(({ value }) => value)]) {
      const size = nearest(ratio);
      const away = Math.hypot(size.width - drawn.width, size.height - drawn.height);
      if (away < distance && size.width <= most.width && size.height <= most.height) [best, distance] = [size, away];
   }
   return best;
}
