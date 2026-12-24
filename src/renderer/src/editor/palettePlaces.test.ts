import { expect, it } from "vitest";
import { palettePlaces } from "./palettePlaces";

const clips = [
   { id: "a", start: 5, end: 10, color: 0 },
   { id: "b", start: 20, end: 30, color: 1 },
];
const places = (query: string) => palettePlaces(query, { start: 5, end: 10, playhead: 8, frameRate: 30 }, clips, 120).map(({ key, time }) => [key, time]);

it("reads times, steps from the playhead and sums", () => {
   expect(places("1:30")).toEqual([["time", 90]]);
   expect(places("+10")).toEqual([["time", 18]]);
   expect(places("-3")).toEqual([["time", 5]]);
   expect(places("end - 2")).toEqual([["time", 8]]);
});
it("stays inside the video", () => {
   expect(places("5:00")).toEqual([["time", 120]]);
   expect(places("-20")).toEqual([["time", 0]]);
});
it("finds clips by number", () => {
   expect(places("clip 2")).toEqual([["clip", 20]]);
   expect(places("2")).toEqual([
      ["time", 2],
      ["clip", 20],
   ]);
   expect(places("clip 3")).toEqual([]);
   expect(places("clip 0")).toEqual([]);
});
it("leaves command searches alone", () => {
   for (const query of ["start", "end", "split", "", "+", "now playing"]) expect(places(query)).toEqual([]);
});
