import { expect, it } from "vitest";
import { recentDirectoryLimit } from "../../../shared/defaults";
import { chosenDirectory, rememberDirectory } from "./directories";

it("lets each video export to its own folder until a different one is chosen", () => {
   expect(chosenDirectory("D:\\videos\\", "D:\\videos")).toBe("");
   expect(chosenDirectory("D:\\exports", "D:\\videos")).toBe("D:\\exports");
});
it("keeps the newest folder first, once", () => {
   expect(rememberDirectory(["/a", "/b"], "/b/", "/videos")).toEqual(["/b", "/a"]);
   expect(rememberDirectory([], "C:\\", "D:\\videos")).toEqual(["C:\\"]);
});
it("leaves out the video's own folder, which is always offered", () => {
   expect(rememberDirectory(["/a"], "/videos/", "/videos")).toEqual(["/a"]);
   expect(rememberDirectory(["/a"], " ", "/videos")).toEqual(["/a"]);
});
it("drops the oldest beyond the limit", () => {
   const full = Array.from({ length: recentDirectoryLimit }, (_, index) => `/${index}`);
   expect(rememberDirectory(full, "/new", "/videos")).toEqual(["/new", ...full.slice(0, -1)]);
});
