import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { EndCardVideo } from "../../../shared/types";
import { FolderLook, type FolderFinds } from "./folderLook";

const readTime = 100;
let files: string[];
let cards: Set<string>;
let read: string[];
let finds: FolderFinds | null;
let look: FolderLook;

beforeEach(() => {
   vi.useFakeTimers();
   files = Array.from({ length: 30 }, (_, index) => `${index}.mp4`);
   cards = new Set(["2.mp4", "20.mp4", "29.mp4"]);
   read = [];
   finds = null;
   const desktop = {
      folderVideos: async () => [...files],
      checkEndCard: async (path: string): Promise<EndCardVideo | null> => {
         const seen = read.includes(path);
         read.push(path);
         if (!seen) await new Promise((resolve) => setTimeout(resolve, readTime));
         return cards.has(path) ? { id: `id ${path}`, path, name: path } : null;
      },
   };
   look = new FolderLook("0.mp4", desktop, (value) => (finds = value));
});
afterEach(() => {
   look.stop();
   vi.useRealTimers();
});
const found = () => finds!.videos.map(({ path }) => path);

it("rests as long as it reads until someone waits, then goes three at a time", async () => {
   await vi.advanceTimersByTimeAsync(readTime * 10 - 1);
   expect(read).toHaveLength(5);
   expect(finds).toMatchObject({ looking: { total: 30 } });
   look.setHurry(true);
   await vi.advanceTimersByTimeAsync(readTime * 5 - 1);
   expect(read.filter((file, index) => read.indexOf(file) === index).length).toBeGreaterThanOrEqual(18);
   look.setHurry(false);
   const before = new Set(read).size;
   await vi.advanceTimersByTimeAsync(readTime * 4);
   expect(new Set(read).size - before).toBeLessThanOrEqual(3);
   await vi.advanceTimersByTimeAsync(readTime * 60);
   expect(new Set(read).size).toBe(30);
   expect(found()).toEqual(["2.mp4", "20.mp4", "29.mp4"]);
   expect(finds!.looking).toBeNull();
});

it("keeps what was found while an export started, and drops what was exported or left out", async () => {
   look.setHurry(true);
   await vi.advanceTimersByTimeAsync(readTime * 12);
   look.forget(["id 2.mp4"], ["id 20.mp4"]);
   expect(found()).toEqual(["29.mp4"]);
   cards.delete("2.mp4");
   look.setHurry(false);
   look.setHurry(true);
   await vi.advanceTimersByTimeAsync(readTime);
   expect(found()).toEqual(["29.mp4"]);
});

it("offers a video again when its export didn't cut it", async () => {
   look.setHurry(true);
   await vi.advanceTimersByTimeAsync(readTime * 12);
   look.forget(["id 2.mp4"], []);
   expect(found()).toEqual(["20.mp4", "29.mp4"]);
   look.setHurry(false);
   look.setHurry(true);
   await vi.advanceTimersByTimeAsync(readTime);
   expect(found()).toEqual(["2.mp4", "20.mp4", "29.mp4"]);
});

it("picks up new videos and drops ones cut elsewhere when someone waits again", async () => {
   look.setHurry(true);
   await vi.advanceTimersByTimeAsync(readTime * 12);
   look.setHurry(false);
   files.push("30.mp4");
   cards.add("30.mp4").delete("20.mp4");
   look.setHurry(true);
   await vi.advanceTimersByTimeAsync(readTime * 2);
   expect(found()).toEqual(["2.mp4", "29.mp4", "30.mp4"]);
   expect(finds!.looking).toBeNull();
});

it("stops reading when it is stopped", async () => {
   await vi.advanceTimersByTimeAsync(readTime * 4);
   look.stop();
   const before = read.length;
   await vi.advanceTimersByTimeAsync(readTime * 20);
   expect(read).toHaveLength(before);
});
