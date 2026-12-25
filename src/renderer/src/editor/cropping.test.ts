import { expect, it } from "vitest";
import type { MediaStream } from "../../../shared/media";
import { cropFromStage, cropSize, dragBox, ratioLabel, uprightCrop } from "./cropping";

const video = (rotation: number, sampleAspectRatio = "1:1") =>
   ({ width: 640, height: 360, rotation, sampleAspectRatio, pixelFormat: "yuv420p", fieldOrder: "progressive" }) as MediaStream;
const picture = { width: 1920, height: 1080 };
const whole = { x: 0, y: 0, ...picture };

it("maps a rectangle on the stage to the stored picture and back, however it is turned", () => {
   const crop = { x: 40, y: 20, width: 400, height: 300 };
   for (const [rotation, x, y] of [
      [0, 40, 20],
      [-90, 40, 40],
      [180, 200, 40],
      [90, 20, 200],
   ] as const) {
      const stream = video(rotation);
      const { width, height } = cropSize(stream, crop);
      const box = { x, y, width, height };
      expect(cropFromStage(stream, box)).toEqual(crop);
      const back = uprightCrop(stream, crop);
      const shown = cropSize(stream, { x: 0, y: 0, width: 640, height: 360 });
      expect(back.x * shown.width).toBeCloseTo(x);
      expect(back.y * shown.height).toBeCloseTo(y);
   }
   // Stretched pixels: the stage is wider than the stored picture.
   expect(cropFromStage(video(0, "2:1"), { x: 200, y: 0, width: 1080, height: 360 })).toEqual({ x: 100, y: 0, width: 540, height: 360 });
});

it("snaps a drag to common ratios, but not when it is pushed against the edge", () => {
   expect(dragBox(whole, "e", { x: -835, y: 0 }, picture, 10)).toMatchObject({ width: 1080, height: 1080 });
   expect(dragBox(whole, "e", { x: -700, y: 0 }, picture, 10).width).toBe(1220);
   expect(dragBox({ ...whole, height: 1076 }, "e", { x: 50, y: 0 }, picture, 10)).toMatchObject({ width: 1920, height: 1076 });
   expect(ratioLabel(dragBox(whole, "se", { x: -400, y: -221 }, picture, 10), picture)).toBe("16:9");
});

it("keeps the opposite side in place and the ratio while locked", () => {
   const from = { x: 100, y: 100, width: 800, height: 200 };
   const box = dragBox(from, "nw", { x: 200, y: 0 }, picture, 10, true);
   expect(box.width / box.height).toBeCloseTo(4);
   expect(box.x + box.width).toBeCloseTo(900);
   expect(box.y + box.height).toBeCloseTo(300);
   expect(dragBox(from, "move", { x: -500, y: 5000 }, picture, 10)).toEqual({ ...from, x: 0, y: 880 });
});
