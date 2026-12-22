import { expect, test } from "vitest";
import { disposableCheck } from "./disposable";

const nal = (...bytes: number[]) => [0, 0, 0, bytes.length, ...bytes];
const annexB = (...bytes: number[]) => [0, 0, 0, 1, ...bytes];
const avc = { codec: "avc1.640028", description: new Uint8Array([1, 0x64, 0, 0x28, 0xff]) };
const hevcDescription = new Uint8Array(23);
hevcDescription[21] = 0xff;
const hevc = { codec: "hvc1.1.6.L120.90", description: hevcDescription };

test("H.264 pictures are disposable when their reference count is zero", () => {
   const check = disposableCheck(avc);
   expect(check(new Uint8Array(nal(0x01, 9, 9)))).toBe(true);
   expect(check(new Uint8Array(nal(0x41, 9, 9)))).toBe(false);
   expect(check(new Uint8Array(nal(0x65, 9, 9)))).toBe(false);
});

test("units before the picture, such as SEI, don't decide", () => {
   expect(disposableCheck(avc)(new Uint8Array([...nal(0x06, 1, 2), ...nal(0x41, 9)]))).toBe(false);
   expect(disposableCheck({ codec: "avc1.640028" })(new Uint8Array([...annexB(0x09, 0xf0), ...annexB(0x01, 9, 9)]))).toBe(true);
});

test("HEVC drops unreferenced pictures of the top temporal layer only", () => {
   const check = disposableCheck(hevc);
   const picture = (type: number, layer: number) => new Uint8Array(nal(type << 1, layer, 9));
   expect(check(picture(19, 1))).toBe(false);
   expect(check(picture(1, 2))).toBe(false);
   expect(check(picture(0, 2))).toBe(true);
   expect(check(picture(0, 1))).toBe(false);
});

test("other codecs keep everything", () => {
   expect(disposableCheck({ codec: "av01.0.08M.08" })(new Uint8Array([0x01, 0x00]))).toBe(false);
});
