import { drawUpright } from "../playback/stage";
import type { Size, StageShape } from "../playback/stage";

const sheetPixels = 4096;

interface Tile {
   sheet: OffscreenCanvasRenderingContext2D;
   x: number;
   y: number;
}

/** Pictures of one video by source time, packed onto 64 MB canvases on the graphics card. The ones unused longest make room for new ones. */
export class FilmSheet {
   private readonly turn: number;
   private readonly tile: Size;
   /** In order of use, oldest first. */
   private readonly tiles = new Map<number, Tile>();
   private readonly free: Tile[] = [];
   private readonly limit: number;
   private sheets = 0;

   constructor(shape: StageShape, { pixels, sheets }: { pixels: number; sheets: number }) {
      this.limit = sheets;
      const scale = Math.min(1, Math.sqrt(pixels / (shape.width * shape.height)));
      this.turn = shape.turn;
      this.tile = {
         width: Math.min(sheetPixels, Math.max(1, Math.round(shape.width * scale))),
         height: Math.min(sheetPixels, Math.max(1, Math.round(shape.height * scale))),
      };
   }

   has(ticks: number): boolean {
      return this.tiles.has(ticks);
   }

   nearest(ticks: number): number | null {
      let best: number | null = null;
      for (const at of this.tiles.keys()) if (best === null || Math.abs(at - ticks) < Math.abs(best - ticks)) best = at;
      return best;
   }

   add(ticks: number, frame: VideoFrame): void {
      if (this.tiles.has(ticks)) return;
      const tile = this.slot();
      if (!tile) return;
      drawUpright(tile.sheet, frame, this.turn, this.tile, tile.x, tile.y);
      this.tiles.set(ticks, tile);
   }

   draw(ticks: number, context: CanvasRenderingContext2D): void {
      const tile = this.tiles.get(ticks)!;
      this.tiles.delete(ticks);
      this.tiles.set(ticks, tile);
      const { width, height } = this.tile;
      context.drawImage(tile.sheet.canvas, tile.x, tile.y, width, height, 0, 0, context.canvas.width, context.canvas.height);
   }

   private slot(): Tile | undefined {
      if (!this.free.length && this.sheets < this.limit) this.addSheet();
      const free = this.free.pop();
      if (free) return free;
      const oldest = this.tiles.entries().next().value;
      if (oldest) this.tiles.delete(oldest[0]);
      return oldest?.[1];
   }

   private addSheet(): void {
      this.sheets++;
      const sheet = new OffscreenCanvas(sheetPixels, sheetPixels).getContext("2d", { alpha: false });
      if (!sheet) return;
      const { width, height } = this.tile;
      for (let y = 0; y + height <= sheetPixels; y += height) for (let x = 0; x + width <= sheetPixels; x += width) this.free.push({ sheet, x, y });
   }
}
