import { z } from "zod";
import type { MediaStream } from "./media";

/** A rectangle of the stored picture in pixels, before the player turns it upright or stretches its pixels. */
export const cropSchema = z.object({
   x: z.number().int().nonnegative(),
   y: z.number().int().nonnegative(),
   width: z.number().int().positive(),
   height: z.number().int().positive(),
});
export type Crop = z.infer<typeof cropSchema>;
type Picture = Pick<MediaStream, "width" | "height" | "pixelFormat" | "fieldOrder">;

/** Smallest side the encoders accept, in pixels. */
export const minCrop = 32;

/** The pixels one color sample covers. Edges between them would shift the colors against the picture. */
export function cropStep(picture: Picture): { x: number; y: number } {
   const format = picture.pixelFormat;
   const narrow = /42[02]|41[01]|^nv|^p0/.test(format);
   const short = /420|410|440|^nv(12|21)|^p0/.test(format);
   const interlaced = !!picture.fieldOrder && !["unknown", "progressive"].includes(picture.fieldOrder);
   return { x: /41[01]/.test(format) ? 4 : narrow ? 2 : 1, y: (/410/.test(format) ? 4 : short ? 2 : 1) * (interlaced ? 2 : 1) };
}

/** The nearest rectangle this picture can be cut to, or undefined when that is all of it. */
export function fitCrop(picture: Picture, crop: Crop): Crop | undefined {
   const step = cropStep(picture);
   const side = (from: number, length: number, size: number, unit: number): [number, number] => {
      const smallest = Math.min(size, minCrop);
      const start = Math.min(Math.max(0, Math.round(from / unit) * unit), Math.floor((size - smallest) / unit) * unit);
      const rounded = Math.round((from + length) / unit) * unit;
      // An odd size has a last color sample that is cut in half, so its edge is allowed too.
      const end = rounded > size - unit / 2 ? size : rounded;
      return [start, Math.min(size, Math.max(end, start + smallest)) - start];
   };
   const [x, width] = side(crop.x, crop.width, picture.width, step.x);
   const [y, height] = side(crop.y, crop.height, picture.height, step.y);
   return width === picture.width && height === picture.height ? undefined : { x, y, width, height };
}

export function sameCrop(a: Crop | undefined, b: Crop | undefined): boolean {
   return a === b || (!!a && !!b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height);
}
