import { expect, it } from "vitest";
import { EvenFrameGrid, FrameGrid } from "./frameGrid";

// Sound from 0, a picture from 0.161 with uneven frames, and sound that outlasts it.
const grid = new FrameGrid([0.161, 0.194, 0.261, 0.301], 0.5);
const clip = (start: number, end: number) => ({ id: "a", color: 0, start, end });

it("follows uneven frames", () => {
   expect([grid.first, grid.last]).toEqual([0.161, 0.301]);
   expect([0.193, 0.194, 0.25, 0.261].map((time) => grid.start(time))).toEqual([0.161, 0.194, 0.194, 0.261]);
   expect([0.161, 0.194, 0.25, 0.301].map((time) => grid.end(time))).toEqual([0.194, 0.261, 0.261, 0.5]);
   expect([0.2, 0.24, 0.29, 0.35, 0.45].map((time) => grid.nearest(time))).toEqual([0.194, 0.261, 0.301, 0.301, 0.5]);
   // A clock can sit a hair before the frame it shows.
   expect(grid.start(0.26099)).toBe(0.261);
});

it("keeps the sound before the first frame reachable", () => {
   expect([grid.start(0.05), grid.end(0.05), grid.nearest(0.05), grid.nearest(0.15)]).toEqual([0, 0.161, 0, 0.161]);
});

it("steps and counts whole frames", () => {
   expect([grid.step(0.194, 1), grid.step(0.261, -1), grid.step(0.5, -1), grid.step(0.5, 1)]).toEqual([0.261, 0.194, 0.301, 0.5]);
   expect([grid.count(0.194, 0.301), grid.count(0.5, 0.261), grid.count(0, 0.161)]).toEqual([2, 2, 0]);
});

it("tells the end of a frame from the start of the next", () => {
   expect([grid.endsAt(0.261, 0.194), grid.endsAt(0.261, 0.261), grid.endsAt(0.261, null)]).toEqual([true, false, false]);
   expect([grid.endsAt(0.25, 0.194), grid.endsAt(0.5, 0.301)]).toEqual([false, true]);
});

it("keeps one frame in a clip", () => {
   expect(grid.floor(clip(0.194, 0.5), "end")).toBeCloseTo(0.067);
   expect(grid.floor(clip(0, 0.5), "end")).toBeCloseTo(0.194);
   expect(grid.floor(clip(0, 0.301), "start")).toBeCloseTo(0.04);
});

it("spaces frames evenly until they are known", () => {
   const even = new EvenFrameGrid(36_000, 1 / 60);
   expect(even.start(7200.01)).toBeCloseTo(7200, 9);
   expect(even.end(7200.01)).toBeCloseTo(7200 + 1 / 60, 9);
   expect(even.last).toBeCloseTo(36_000 - 1 / 60, 9);
   expect([even.first, even.nearest(36_000), even.end(36_000)]).toEqual([0, 36_000, 36_000]);
});
