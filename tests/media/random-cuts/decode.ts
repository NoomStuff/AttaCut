import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { open, rm } from "node:fs/promises";
import { runMedia } from "../../media-cli.ts";

/**
 * Reads files with the ffmpeg command line in its own process, start to end. The app's export check seeks to a few frames
 * through its media engine, so neither its seeking, its frame matching nor its decoder settings can hide a fault here.
 */
export interface Stream {
   index: number;
   codec_type: string;
   codec_name: string;
   time_base: string;
   start_time?: string;
   sample_rate?: string;
   pix_fmt?: string;
   disposition: Record<string, number>;
   tags?: Record<string, string>;
   side_data_list?: Record<string, unknown>[];
   [key: string]: unknown;
}
export interface Details {
   format: { format_name: string; start_time?: string; duration?: string; tags?: Record<string, string> };
   streams: Stream[];
   chapters: { start_time: string; end_time: string; tags?: Record<string, string> }[];
}
export interface Packet {
   stream: number;
   pts: number;
   duration: number;
   key: boolean;
   /** Only there to start the decoder, never played. */
   silent: boolean;
   hash: string;
}
export interface Picture {
   time: number;
   hash: string;
}
export interface Decoded {
   pictures: Picture[];
   frameSize: number;
   warnings: string[];
   /** The raw picture at an index. */
   read: (index: number) => Promise<Buffer>;
   close: () => Promise<void>;
}

const md5 = (data: Buffer) => createHash("md5").update(data).digest("hex");

export async function details(path: string): Promise<Details> {
   return JSON.parse(await runMedia("ffprobe", ["-v", "error", "-show_format", "-show_streams", "-show_chapters", "-of", "json", path])) as Details;
}

export async function packets(path: string): Promise<Packet[]> {
   const text = await runMedia("ffprobe", [
      ...["-v", "error", "-show_packets", "-show_data_hash", "md5", "-show_entries", "packet=stream_index,pts_time,dts_time,duration_time,flags,data_hash"],
      ...["-of", "compact=p=0", path],
   ]);
   const list = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith("stream_index"))
      .map((line) => {
         const fields = Object.fromEntries(line.split("|").map((field) => field.split("=") as [string, string]));
         return {
            stream: Number(fields["stream_index"]),
            pts: Number(fields["pts_time"] === "N/A" ? fields["dts_time"] : fields["pts_time"]),
            duration: Number(fields["duration_time"]) || 0,
            key: fields["flags"]!.startsWith("K"),
            silent: fields["flags"]![1] === "D",
            hash: fields["data_hash"]!,
         };
      });
   if (/\.(mpg|vob)$/i.test(path)) correctLateSound(list);
   return list;
}
/** FFmpeg gives some AC-3 packets of a program stream a time one packet late, up to one that repeats the time before it. */
function correctLateSound(list: Packet[]): void {
   for (const stream of new Set(list.map((packet) => packet.stream))) {
      const track = list.filter((packet) => packet.stream === stream);
      for (let index = 1; index < track.length; index++) {
         const { pts, duration } = track[index - 1]!;
         if (!duration || Math.abs(track[index]!.pts - pts - 2 * duration) > 0.001) continue;
         const repeat = track.findIndex((packet, at) => at > index && Math.abs(packet.pts - track[at - 1]!.pts) < 0.001);
         if (repeat > 0 && repeat - index <= 16) for (const packet of track.slice(index, repeat)) packet.pts -= duration;
      }
   }
}

function ffmpeg(args: string[]) {
   const child = spawn(process.env["FFMPEG_PATH"] || "ffmpeg", ["-hide_banner", "-nostdin", "-v", "level+warning", ...args], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
   });
   const errors: Buffer[] = [];
   child.stderr.on("data", (chunk: Buffer) => errors.push(chunk));
   const closed = once(child, "close") as Promise<[number | null]>;
   const finish = async () => {
      const [code] = await closed;
      const text = Buffer.concat(errors).toString().trim();
      if (code !== 0) throw new Error(text || `ffmpeg exited with code ${code}`);
      // Decoder addresses differ on every run.
      return [
         ...new Set(
            text
               .split(/\r?\n/)
               .map((line) => line.replace(/ @ 0x[0-9a-f]+/g, "").trim())
               .filter(Boolean)
         ),
      ];
   };
   return { stdout: child.stdout, finish };
}

export function pictureSize(stream: Stream, pixel = stream.pix_fmt!): number {
   const width = Number(stream["width"]);
   const height = Number(stream["height"]);
   const chroma = [Math.ceil(width / 2), Math.ceil(height / 2)] as const;
   const planes: Record<string, number> = { "420": 2 * chroma[0] * chroma[1], "422": 2 * chroma[0] * height, "444": 2 * width * height };
   const layout = /^yuvj?(420|422|444)p(10le|12le)?$/.exec(pixel);
   if (!layout) throw new Error(`The checker cannot read ${pixel} pictures.`);
   return (width * height + planes[layout[1]!]!) * (layout[2] ? 2 : 1);
}
const raw = ["-map", "0:V:0", "-fps_mode", "passthrough", "-enc_time_base", "demux", "-f", "rawvideo"];
/** Joined parts can name different colors or sizes; converting between them would hide it. */
const input = (path: string) => ["-reinit_filter", "0", "-noautorotate", "-i", path];

/** Bytes the pictures of a file take as raw video, or NaN when it does not say how many there are. */
export function rawSize(info: Details, video: Stream): number {
   const [num, den] = String(video["avg_frame_rate"]).split("/").map(Number);
   return pictureSize(video) * Number(info.format.duration) * (num! / den!);
}
/** Files with more raw video than this are decoded again in short stretches instead of kept on disk. */
const keptOnDisk = 1e8;

/** Every picture of a file with its time on the container's clock. */
export async function decode(path: string, info: Details, video: Stream, scratch: string): Promise<Decoded> {
   return rawSize(info, video) > keptOnDisk ? decodeLong(path, video) : decodeShort(path, video, scratch);
}
async function decodeShort(path: string, video: Stream, scratch: string): Promise<Decoded> {
   const size = pictureSize(video);
   // The command line guesses times for AVI, one frame late, so they come from ffprobe.
   const times = runMedia("ffprobe", [
      ...["-v", "error", "-select_streams", String(video.index), "-show_entries", "frame=best_effort_timestamp_time", "-of", "compact=p=0:nk=1", path],
   ]);
   const { stdout, finish } = ffmpeg([...input(path), ...raw, "pipe:1"]);
   const file = await open(scratch, "w+");
   const close = async () => {
      await file.close();
      await rm(scratch, { force: true });
   };
   try {
      const hashes: string[] = [];
      let parts: Buffer[] = [];
      let length = 0;
      for await (const chunk of stdout as AsyncIterable<Buffer>) {
         parts.push(chunk);
         length += chunk.length;
         if (length < size) continue;
         let data = Buffer.concat(parts);
         for (; data.length >= size; data = data.subarray(size)) {
            const picture = data.subarray(0, size);
            await file.write(picture);
            hashes.push(md5(picture));
         }
         parts = [data];
         length = data.length;
      }
      const warnings = await finish();
      if (length) throw new Error(`${path} decodes to pictures of another size.`);
      const lines = (await times).split(/\r?\n/).filter(Boolean);
      if (lines.length !== hashes.length) throw new Error(`${lines.length} timestamps for ${hashes.length} pictures`);
      const shown = lines.map((line) => Number.parseFloat(line));
      // ffprobe knows no time for the last pictures of an AVI with reordered frames.
      for (const [index, time] of shown.entries()) if (Number.isNaN(time) && index > 1) shown[index] = 2 * shown[index - 1]! - shown[index - 2]!;
      const read = async (index: number) => {
         const data = Buffer.allocUnsafe(size);
         await file.read(data, 0, size, index * size);
         return data;
      };
      return { pictures: hashes.map((hash, index) => ({ time: shown[index]!, hash })), frameSize: size, warnings, read, close };
   } catch (error) {
      await close();
      throw error;
   }
}

/** Hashes and times of every picture, both from ffmpeg, so hours of raw video never pass through this process. */
async function hashPictures(
   path: string,
   decoder: string[] = [],
   output: string[] = []
): Promise<{ pictures: Picture[]; sizes: number[]; warnings: string[] }> {
   const { stdout, finish } = ffmpeg([...decoder, "-copyts", ...input(path), ...output, ...raw.slice(0, -1), "framemd5", "pipe:1"]);
   const chunks: Buffer[] = [];
   for await (const chunk of stdout as AsyncIterable<Buffer>) chunks.push(chunk);
   const warnings = await finish();
   const text = Buffer.concat(chunks).toString();
   const [num, den] = /^#tb 0: (\d+)\/(\d+)/m.exec(text)!.slice(1).map(Number);
   const lines = text.split(/\r?\n/).filter((line) => line.startsWith("0,"));
   const fields = lines.map((line) => line.split(",").map((field) => field.trim()));
   return {
      pictures: fields.map((field) => ({ time: (Number(field[2]) * num!) / den!, hash: field[5]! })),
      sizes: [...new Set(fields.map((field) => Number(field[4])))],
      warnings,
   };
}
const stretchLength = 24;
async function decodeLong(path: string, video: Stream): Promise<Decoded> {
   const size = pictureSize(video);
   const { pictures, sizes, warnings } = await hashPictures(path);
   if (sizes.some((bytes) => bytes !== size)) throw new Error(`${path} decodes to pictures of another size.`);
   const started = Number((await details(path)).format.start_time) || 0;
   const stretch = async (first: number): Promise<Buffer[]> => {
      const count = Math.min(stretchLength, pictures.length - first);
      // FFmpeg can seek past its target in MP4, so a stretch that starts late is read again from further back.
      for (const back of [0, 30, 300]) {
         const from = Math.max(0, first - back);
         const time = pictures[from]!.time - started;
         const before = from ? (pictures[from]!.time - pictures[from - 1]!.time) / 3 : 0;
         const found = (await seekPictures(path, video, Math.max(0, time - before), count + first - from)).slice(first - from);
         if (found.length === count && found.every((picture, index) => md5(picture) === pictures[first + index]!.hash)) return found;
      }
      throw new Error(`${path} shows other pictures from ${pictures[first]!.time}s when it is read from there.`);
   };
   const recent = new Map<number, Promise<Buffer[]>>();
   const read = async (index: number) => {
      const first = index - (index % stretchLength);
      let pending = recent.get(first);
      if (!pending) {
         for (const old of [...recent.keys()].slice(0, Math.max(0, recent.size - 2))) recent.delete(old);
         recent.set(first, (pending = stretch(first)));
      }
      return (await pending)[index - first]!;
   };
   return { pictures, frameSize: size, warnings, read, close: async () => recent.clear() };
}

async function seekPictures(path: string, video: Stream, time: number, count: number): Promise<Buffer[]> {
   const { stdout, finish } = ffmpeg(["-ss", time.toFixed(6), ...input(path), "-frames:v", String(count), ...raw, "pipe:1"]);
   const chunks: Buffer[] = [];
   for await (const chunk of stdout as AsyncIterable<Buffer>) chunks.push(chunk);
   await finish();
   const data = Buffer.concat(chunks);
   const size = pictureSize(video);
   return Array.from({ length: Math.floor(data.length / size) }, (_, index) => data.subarray(index * size, (index + 1) * size));
}
/** The first pictures a player shows after seeking to `time`. */
export const seekTo = async (path: string, video: Stream, time: number, count: number): Promise<string[]> =>
   (await seekPictures(path, video, time, count)).map(md5);

/** How each keyframe tells players to show its pictures. Decoders give the same pixels whatever the labels say. No range means limited. */
export async function colorLabels(path: string, video: Stream): Promise<Set<string>> {
   const text = await runMedia("ffprobe", [
      ...["-v", "error", "-skip_frame", "nokey", "-select_streams", String(video.index)],
      ...["-show_entries", "frame=color_range,color_space,color_primaries,color_transfer,chroma_location,sample_aspect_ratio", "-of", "compact=p=0", path],
   ]);
   return new Set(
      text
         .split(/\r?\n/)
         .filter(Boolean)
         .map((line) => line.replace(/\|(side_data.*)?$/, "").replace("color_range=unknown", "color_range=tv"))
   );
}

const secondDecoders: Record<string, string[]> = {
   vp8: ["-c:v", "libvpx"],
   vp9: ["-c:v", "libvpx-vp9"],
   av1: ["-c:v", "libaom-av1"],
};
const gpuDecoder = process.platform === "win32" ? "d3d11va" : "vaapi";
/** Checksums of all pictures through a decoder that shares no code with FFmpeg's own, or null when there is none. */
export async function secondOpinion(path: string, video: Stream, hardware: boolean): Promise<string[] | null> {
   const pixel = video.pix_fmt!;
   const gpu = hardware && ((video.codec_name === "h264" && /^yuvj?420p$/.test(pixel)) || (video.codec_name === "hevc" && /^yuv420p(10le)?$/.test(pixel)));
   const decoder = secondDecoders[video.codec_name] ?? (gpu ? ["-hwaccel", gpuDecoder] : null);
   if (!decoder) return null;
   const { pictures, warnings } = await hashPictures(path, decoder, ["-pix_fmt", pixel]);
   // The hardware does not take every profile, and then FFmpeg falls back to its own decoder.
   if (gpu && warnings.some((line) => /failed setup for format|hwaccel initiali[sz]ation|no device available/i.test(line))) return null;
   return pictures.map((picture) => picture.hash);
}

export interface Sound {
   rate: number;
   frameBytes: number;
   /** Runs of samples that play without a gap. */
   runs: { start: number; data: Buffer }[];
}
/** Decoded samples of one audio track, placed on the container's clock. */
export async function sound(path: string, stream: Stream): Promise<Sound> {
   const text = await runMedia("ffprobe", [
      ...["-v", "error", "-select_streams", String(stream.index), "-show_entries", "frame=pts_time,nb_samples", "-of", "compact=p=0", path],
   ]);
   const { stdout, finish } = ffmpeg(["-threads", "1", "-i", path, "-map", `0:${stream.index}`, "-f", "s32le", "-c:a", "pcm_s32le", "pipe:1"]);
   const chunks: Buffer[] = [];
   for await (const chunk of stdout as AsyncIterable<Buffer>) chunks.push(chunk);
   await finish();
   const data = Buffer.concat(chunks);
   const rate = Number(stream.sample_rate);
   const frameBytes = 4 * Number(stream["channels"]);
   const runs: Sound["runs"] = [];
   let at = 0;
   for (const line of text.split(/\r?\n/).filter(Boolean)) {
      const fields = Object.fromEntries(line.split("|").map((field) => field.split("=") as [string, string]));
      const start = Number(fields["pts_time"]);
      const bytes = Number(fields["nb_samples"]) * frameBytes;
      const part = data.subarray(at, at + bytes);
      at += bytes;
      const last = runs.at(-1);
      // Containers round packet times, Matroska to milliseconds.
      if (last && Math.abs(last.start + last.data.length / frameBytes / rate - start) < 0.0025) last.data = data.subarray(at - bytes - last.data.length, at);
      else runs.push({ start, data: part });
   }
   if (at !== data.length) throw new Error(`Audio track ${stream.index} decodes to ${data.length} bytes, its frames hold ${at}.`);
   return { rate, frameBytes, runs };
}

/** Two seconds of a track as a player hears them from `time` on after seeking no further back than `earliest`, in mono at 8 kHz. */
export async function hear(path: string, track: number, time: number, earliest: number): Promise<Float32Array> {
   const early = Math.min(time - earliest, 0.5);
   const { stdout, finish } = ffmpeg([
      ...["-ss", (time - early).toFixed(6), "-i", path, "-map", `0:a:${track}`, "-t", (2 + early).toFixed(6)],
      ...["-af", "aresample=8000:async=1:first_pts=0", "-ac", "1", "-f", "f32le", "pipe:1"],
   ]);
   const chunks: Buffer[] = [];
   for await (const chunk of stdout as AsyncIterable<Buffer>) chunks.push(chunk);
   await finish();
   const data = Buffer.concat(chunks);
   const all = new Float32Array(data.buffer.slice(data.byteOffset, data.byteOffset + (data.length & ~3)) as ArrayBuffer);
   return all.slice(Math.round(early * 8000));
}

/** Peak signal-to-noise ratio in dB, over all planes. */
export function psnr(a: Buffer, b: Buffer, pixel: string): number {
   const deep = /1[02]le$/.exec(pixel)?.[0];
   const view = (data: Buffer) => (deep ? new Uint16Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.length) as ArrayBuffer) : data);
   const [left, right] = [view(a), view(b)];
   let sum = 0;
   for (let index = 0; index < left.length; index++) sum += (left[index]! - right[index]!) ** 2;
   const peak = deep === "10le" ? 1023 : deep ? 4095 : 255;
   return sum ? 10 * Math.log10((peak * peak * left.length) / sum) : Infinity;
}
