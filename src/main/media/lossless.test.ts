import { describe, expect, it } from "vitest";
import { isPacketSubsequence } from "./verify.ts";
import { cleanEnds } from "./cut.ts";

describe("lossless packet check", () => {
   it("accepts source packets in order with skipped ones and rejects anything changed or reordered", () => {
      const source = ["k1", "b1", "b2", "p1", "p2", "k2", "p3"];
      expect(isPacketSubsequence(["k1", "p1", "p2"], source)).toBe(true);
      expect(isPacketSubsequence(["k2", "p3"], source)).toBe(true);
      expect(isPacketSubsequence(["k1", "x", "p1"], source)).toBe(false);
      expect(isPacketSubsequence(["p1", "k1"], source)).toBe(false);
      expect(isPacketSubsequence(["p3", "p3"], source)).toBe(false);
   });
   it("stops a copy only where every kept frame decodes before every dropped one", () => {
      // I0 P3 B1 B2 P6 B4 B5 in decode order: a copy can end after I0 or after the B frames that P3 anchors.
      const reordered = [0, 3, 1, 2, 6, 4, 5].map((pts, dts) => ({ pts, dts, key: false }));
      expect(cleanEnds(reordered)).toEqual([1, 4]);
      const inOrder = [0, 1, 2, 3].map((pts) => ({ pts, dts: pts, key: false }));
      expect(cleanEnds(inOrder)).toEqual([1, 2, 3]);
      // A window that opens on a keyframe can stop right before it.
      expect(cleanEnds(reordered.map((packet, index) => ({ ...packet, key: index === 0 })))).toEqual([0, 1, 4]);
   });
   it("allows a stop right before a keyframe whose leading pictures open the window", () => {
      // An open GOP: I2 decodes first but B0 and B1 are shown before it.
      const leading = [2, 0, 1, 5, 3, 4].map((pts, dts) => ({ pts, dts, key: pts === 2 }));
      expect(cleanEnds(leading)).toEqual([0, 3]);
   });
});
