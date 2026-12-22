import type { MediaStream } from "../../../shared/media";

export interface Size {
   width: number;
   height: number;
}
/** How a video's stored pictures are shown: square pixels, turned upright. */
export interface StageShape extends Size {
   /** Clockwise degrees from the stored picture to the upright one. */
   turn: number;
}

function aspect(stream: MediaStream): number {
   const [num = 1, den = 1] = (stream.sampleAspectRatio ?? "1:1").split(":").map(Number);
   return num > 0 && den > 0 ? num / den : 1;
}

/** The upright size, limited to 4K. */
export function stageShape(stream: MediaStream): StageShape {
   const turn = ((-stream.rotation % 360) + 360) % 360;
   const width = Math.round(stream.width * aspect(stream));
   const scale = Math.min(1, 3840 / Math.max(width, stream.height));
   const stored = { width: Math.round(width * scale), height: Math.round(stream.height * scale) };
   return turn === 90 || turn === 270 ? { width: stored.height, height: stored.width, turn } : { ...stored, turn };
}

/** Draws a stored picture upright into the given area. */
export function drawUpright(
   context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
   frame: VideoFrame,
   turn: number,
   { width, height }: Size,
   x = 0,
   y = 0
): void {
   if (turn === 90) context.setTransform(0, 1, -1, 0, x + width, y);
   else if (turn === 180) context.setTransform(-1, 0, 0, -1, x + width, y + height);
   else if (turn === 270) context.setTransform(0, -1, 1, 0, x, y + height);
   else context.setTransform(1, 0, 0, 1, x, y);
   if (turn === 90 || turn === 270) context.drawImage(frame, 0, 0, height, width);
   else context.drawImage(frame, 0, 0, width, height);
   context.setTransform(1, 0, 0, 1, 0, 0);
}
