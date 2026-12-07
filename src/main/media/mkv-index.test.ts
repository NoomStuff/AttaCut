import { describe, expect, it } from "vitest";
import { readElement, readVint } from "./mkv-index.ts";

describe("readVint", () => {
   it("recognizes unknown sizes as all-ones data bits", () => {
      const unknown = Buffer.from([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
      expect(readVint(unknown, 0, unknown.length, true)!.unknown).toBe(true);
      const known = Buffer.from([0x01, 0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
      expect(readVint(known, 0, known.length, true)!.unknown).toBe(false);
   });
   it("rejects truncated and oversized integers", () => {
      expect(readVint(Buffer.from([0x40]), 0, 1, true)).toBeNull();
      expect(readVint(Buffer.from([0x00, 0xff]), 0, 2, true)).toBeNull();
      expect(readVint(Buffer.alloc(0), 0, 0, false)).toBeNull();
   });
});
describe("readElement", () => {
   it("parses an element header and body range", () => {
      const data = Buffer.from([0x18, 0x53, 0x80, 0x67, 0x84, 0x01, 0x02, 0x03, 0x04]);
      const element = readElement(data)!;
      expect(element.id).toBe(0x18538067);
      expect(element.size).toBe(4);
      expect(element.bodyStart).toBe(5);
      expect(element.bodyEnd).toBe(9);
   });
});
