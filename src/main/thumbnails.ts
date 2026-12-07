import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { primaryVideo } from "../shared/media.ts";
import { pathKey } from "./files.ts";
import { isHdrTransfer, tonemapToBt709 } from "./media/formats.ts";
import type { ProbedSource } from "./media/probe.ts";
import { ffmpegBase, runMedia } from "./media/process.ts";

/** Wide enough to stand in for the video at a typical window size until its first frame shows. */
const width = 1280;
const diskLimit = 300;
const memoryLimit = 16;

/**
 * Stills that stand in for a video while it opens: its first frame, or the frame it was left
 * on, which is where it reopens. Keyed by path, size, modification time and playhead, so a
 * changed file or another position never shows the wrong picture.
 */
export class Thumbnails {
   private readonly folder: string;
   private readonly memory = new Map<string, string>();
   private readonly pending = new Map<string, Promise<string | null>>();
   constructor(folder: string) {
      this.folder = folder;
   }
   /** A stored still of the frame at `time`, without making one. */
   async cached(path: string, time = 0): Promise<string | null> {
      const key = await this.key(path, time).catch(() => null);
      if (!key) return null;
      const remembered = this.memory.get(key);
      if (remembered) return this.remember(key, remembered);
      const running = this.pending.get(key);
      if (running) return running.catch(() => null);
      const data = await readFile(join(this.folder, `${key}.jpg`)).catch(() => null);
      return data ? this.remember(key, `data:image/jpeg;base64,${data.toString("base64")}`) : null;
   }
   /** The stored first-frame still, or a new one decoded from the probed source. */
   async get(source: ProbedSource, priority: "interactive" | "background", signal?: AbortSignal): Promise<string | null> {
      const key = this.keyFor(source.path, source.size, source.modified, 0);
      const known = await this.cached(source.path);
      if (known) return known;
      const running = this.pending.get(key);
      if (running) return running;
      const work = this.make(source, key, 0, priority, signal).finally(() => this.pending.delete(key));
      this.pending.set(key, work);
      return work;
   }
   /** Makes the still a video reopens with when it was left at `time`. */
   async keep(source: ProbedSource, time: number): Promise<void> {
      const key = this.keyFor(source.path, source.size, source.modified, time);
      if (this.memory.has(key) || this.pending.has(key) || (await this.cached(source.path, time))) return;
      const work = this.make(source, key, time, "background").finally(() => this.pending.delete(key));
      this.pending.set(key, work);
      await work;
   }
   /** Keeps the newest stills on disk. */
   async prune(): Promise<void> {
      const names = await readdir(this.folder).catch(() => [] as string[]);
      if (names.length <= diskLimit) return;
      const files = await Promise.all(names.map(async (name) => ({ name, time: (await stat(join(this.folder, name)).catch(() => null))?.mtimeMs ?? 0 })));
      files.sort((a, b) => b.time - a.time);
      await Promise.all(files.slice(diskLimit).map((file) => rm(join(this.folder, file.name), { force: true })));
   }
   async clear(): Promise<void> {
      this.memory.clear();
      await rm(this.folder, { recursive: true, force: true });
   }
   private async make(source: ProbedSource, key: string, time: number, priority: "interactive" | "background", signal?: AbortSignal): Promise<string | null> {
      const video = primaryVideo(source);
      if (!video) return null;
      const hdr = isHdrTransfer(video.colorTransfer);
      // Square pixels and the display size, like the player shows them.
      const filters = [
         `scale='min(${width},iw*sar)':'trunc(ow/dar/2)*2'`,
         "setsar=1",
         ...(hdr ? [tonemapToBt709("yuv420p")] : []),
         // Full-range JPEG from limited-range video keeps the player's black level.
         "format=yuvj420p",
      ];
      const chunks: Buffer[] = [];
      await runMedia(
         "ffmpeg",
         [
            ...ffmpegBase,
            ...(time > 0 ? ["-ss", time.toFixed(6)] : []),
            "-i",
            // The original, not a snapshot: the still may be made after the video was closed.
            source.path,
            "-map",
            `0:${video.index}`,
            "-frames:v",
            "1",
            "-vf",
            filters.join(","),
            "-q:v",
            "4",
            "-f",
            "image2pipe",
            "-c:v",
            "mjpeg",
            "-",
         ],
         { signal, priority, onBytes: (chunk) => void chunks.push(chunk) }
      );
      const data = Buffer.concat(chunks);
      if (!data.length) return null;
      // A file that changed while it was read must not be stored under its old identity.
      if (key !== (await this.key(source.path, time).catch(() => null))) return null;
      await mkdir(this.folder, { recursive: true });
      const target = join(this.folder, `${key}.jpg`);
      await writeFile(`${target}.tmp`, data);
      await rename(`${target}.tmp`, target);
      return this.remember(key, `data:image/jpeg;base64,${data.toString("base64")}`);
   }
   private remember(key: string, url: string): string {
      this.memory.delete(key);
      this.memory.set(key, url);
      while (this.memory.size > memoryLimit) this.memory.delete(this.memory.keys().next().value!);
      return url;
   }
   private async key(path: string, time: number): Promise<string> {
      const info = await stat(path);
      return this.keyFor(path, info.size, info.mtimeMs, time);
   }
   private keyFor(path: string, size: number, modified: number, time: number): string {
      return createHash("sha1")
         .update(JSON.stringify([pathKey(resolve(path)), size, modified, Math.round(time * 1000)]))
         .digest("hex");
   }
}
