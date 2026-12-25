import { expect, it } from "vitest";
import { fitCrop } from "./crop";

const picture = (width: number, height: number, pixelFormat = "yuv420p", fieldOrder = "progressive") =>
   ({ width, height, pixelFormat, fieldOrder }) as Parameters<typeof fitCrop>[0];

it("keeps edges on whole color samples, except at the picture's own odd edge", () => {
   expect(fitCrop(picture(640, 360), { x: 11, y: 33, width: 401, height: 201 })).toEqual({ x: 12, y: 34, width: 400, height: 200 });
   expect(fitCrop(picture(720, 576, "yuv420p", "tt"), { x: 0, y: 70, width: 720, height: 430 })).toEqual({ x: 0, y: 72, width: 720, height: 428 });
   expect(fitCrop(picture(640, 360, "yuv444p"), { x: 11, y: 33, width: 401, height: 201 })).toEqual({ x: 11, y: 33, width: 401, height: 201 });
   expect(fitCrop(picture(321, 181), { x: 20, y: 22, width: 301, height: 159 })).toEqual({ x: 20, y: 22, width: 301, height: 159 });
});

it("is no crop when everything is kept, and never gets too small or leaves the picture", () => {
   expect(fitCrop(picture(321, 181), { x: 0, y: 0, width: 321, height: 181 })).toBeUndefined();
   expect(fitCrop(picture(640, 360), { x: 638, y: 358, width: 2, height: 2 })).toEqual({ x: 608, y: 328, width: 32, height: 32 });
   expect(fitCrop(picture(640, 360), { x: 100, y: 0, width: 9000, height: 9000 })).toEqual({ x: 100, y: 0, width: 540, height: 360 });
});
