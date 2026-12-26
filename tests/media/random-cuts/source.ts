import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ffmpegBase, runMedia } from "../../media-cli.ts";
import type { Random } from "./random.ts";

export interface AudioSpec {
   codec: string;
   /** Seconds of picture before the sound starts, and seconds of picture left after it ends. */
   late: number;
   early: number;
}
/** Everything that decides a generated source file. */
export interface SourceSpec {
   codec: "h264" | "hevc" | "av1" | "vp9" | "vp8" | "mpeg4" | "mpeg2video";
   container: string;
   size: string;
   rate: string;
   frames: number;
   gop: number;
   bframes: number;
   openGop: boolean;
   pixel: string;
   timing: "constant" | "jitter" | "dropped" | "pause" | "slowing";
   /** Extra keyframes between the regular ones, by frame. */
   forced: number[];
   /** Encoder settings only some codecs have. */
   extra: string;
   rotation: number;
   audio: AudioSpec[];
   subtitles: boolean;
   chapters: boolean;
   fragmented: boolean;
   /** A tag of the app that made the file, which plain MP4 tags have no room for. */
   appTag?: boolean;
   /** Seconds the container's clock starts at. */
   origin: number;
   /** Stream-copy the finished file from this many seconds, as recorders and clip sites do. */
   trim: number;
   /** Stream-copy only this many seconds, which leaves out frames shown before the last ones that are kept. */
   stop?: number;
   /** Seconds an edit list hides at the end, as phones do when they trim. */
   hidden?: number;
}

const audioCodecs: Record<string, string[]> = {
   ".mp4": ["aac", "aac", "libopus", "ac3", "libmp3lame", "alac", "flac", "flac32"],
   ".mov": ["aac", "pcm_s16le", "pcm_s24le", "alac"],
   ".mkv": ["aac", "libopus", "libvorbis", "flac", "flac32", "pcm_s16le", "ac3"],
   ".webm": ["libopus", "libvorbis"],
   ".ts": ["aac", "ac3", "mp2"],
   ".mts": ["ac3", "aac"],
   ".avi": ["libmp3lame", "pcm_s16le", "ac3"],
   ".flv": ["aac", "libmp3lame"],
   ".mpg": ["mp2", "ac3"],
};
/** FFmpeg calls 32-bit FLAC experimental, and FLAC in MP4 too. */
function audioArguments(codec: string, index: number): string[] {
   const depth = { flac: "s16", flac32: "s32" }[codec];
   return depth ? [`-c:a:${index}`, "flac", `-sample_fmt:a:${index}`, depth, "-strict", "-2"] : [`-c:a:${index}`, codec];
}
const containers: Record<SourceSpec["codec"], string[]> = {
   h264: [".mp4", ".mp4", ".mov", ".mkv", ".ts", ".mts", ".flv", ".avi", ".m4v"],
   hevc: [".mp4", ".mov", ".mkv", ".ts"],
   av1: [".mp4", ".mkv", ".webm"],
   vp9: [".webm", ".mkv", ".mp4"],
   vp8: [".webm", ".mkv"],
   mpeg4: [".avi", ".mp4", ".mkv"],
   mpeg2video: [".mpg", ".ts", ".mkv"],
};
const isMp4 = (container: string) => [".mp4", ".mov", ".m4v"].includes(container);
/** Containers that count frames, or whose muxer needs a steady clock. */
const steady = (container: string) => [".avi", ".mpg"].includes(container);

export function randomSource(random: Random): SourceSpec {
   const codec = random.pick(["h264", "h264", "h264", "h264", "hevc", "hevc", "hevc", "av1", "av1", "vp9", "vp9", "vp8", "mpeg4", "mpeg2video"] as const);
   const container = random.pick(containers[codec]);
   const modern = !["mpeg4", "mpeg2video"].includes(codec);
   const rate = random.pick(
      modern ? ["24", "25", "30", "60", "24000/1001", "30000/1001", "60000/1001", "12.5", "7", "48", "120"] : ["24", "25", "30", "30000/1001", "50"]
   );
   const perSecond = rate.split("/").map(Number);
   const speed = perSecond[0]! / (perSecond[1] ?? 1);
   const frames = Math.round(Math.max(40, Math.min(240, speed * (2 + random.next() * 5))));
   const reorders = ["h264", "hevc", "mpeg4", "mpeg2video"].includes(codec);
   const bframes =
      reorders && !(codec === "h264" && container === ".avi") ? random.pick(codec === "h264" || codec === "hevc" ? [0, 1, 2, 3, 3, 5, 8] : [0, 1, 2]) : 0;
   const pixels: Record<string, string[]> = {
      h264: ["yuv420p", "yuv420p", "yuv420p", "yuvj420p", "yuv420p10le", "yuv444p", "yuv422p"],
      hevc: ["yuv420p", "yuv420p", "yuv420p10le", "yuv422p10le"],
      av1: ["yuv420p", "yuv420p", "yuv420p10le"],
      vp9: ["yuv420p", "yuv420p", "yuv420p10le", "yuv444p"],
   };
   const extras: Partial<Record<SourceSpec["codec"], string[]>> = {
      h264: ["", "", "ref=16", "b-pyramid=none", "slices=4", "cabac=0", "weightp=0:ref=1", "intra-refresh=1", "bff=1"],
      hevc: ["", "", "ref=5", "b-pyramid=0", "repeat-headers=1", "slices=2"],
      av1: ["", "svt"],
      vp9: ["", "alt-ref"],
      vp8: ["", "alt-ref"],
   };
   const steadyClock = steady(container) || !modern;
   const seconds = frames / speed;
   const tracks = random.pick([0, 1, 1, 1, 2, 3]);
   const sounds = container === ".m4v" ? audioCodecs[".mp4"]!.filter((name) => !["libopus", "flac", "flac32"].includes(name)) : audioCodecs[container]!;
   const extra = random.pick(extras[codec] ?? [""]);
   const origin = !steady(container) && random.chance(0.15) ? random.pick([0.5, 3.337, 100]) : 0;
   return {
      codec,
      container,
      size: random.pick(["176x144", "176x144", extra === "bff=1" ? "176x144" : "178x146", "320x180"]),
      rate,
      frames,
      gop: random.pick([1, 7, 12, 30, 30, 48, 60, 250]),
      bframes,
      openGop: reorders && random.chance(0.5),
      pixel: random.pick(pixels[codec] ?? ["yuv420p"]),
      timing: steadyClock || random.chance(0.6) ? "constant" : random.pick(["jitter", "dropped", "pause", "slowing"]),
      forced: random.chance(0.3) ? Array.from({ length: random.between(1, 4) }, () => random.between(1, frames - 1)).sort((a, b) => a - b) : [],
      extra,
      rotation: (isMp4(container) || container === ".mkv") && random.chance(0.15) ? random.pick([90, 180, 270]) : 0,
      audio: Array.from({ length: tracks }, () => ({
         codec: random.pick(sounds),
         late: random.chance(0.25) ? Number((random.next() * seconds * 0.5).toFixed(3)) : 0,
         early: random.chance(0.25) ? Number((random.next() * seconds * 0.4).toFixed(3)) : 0,
      })),
      subtitles: [".mp4", ".mkv", ".mov"].includes(container) && random.chance(0.2),
      chapters: [".mp4", ".mkv", ".mov"].includes(container) && !origin && random.chance(0.2),
      fragmented: container === ".mp4" && random.chance(0.15),
      ...(isMp4(container) && random.chance(0.1) ? { appTag: true } : {}),
      origin,
      trim: random.chance(0.15) ? Number((random.next() * seconds * 0.4).toFixed(3)) : 0,
      ...(random.chance(0.1) ? { stop: Number((seconds * (0.5 + random.next() * 0.4)).toFixed(3)) } : {}),
      ...(isMp4(container) && random.chance(0.1) ? { hidden: Number((random.next() * seconds * 0.2).toFixed(3)) } : {}),
   };
}

/** The same file with one thing less in it, most drastic first, for shrinking a failure. */
export function simplerSources(spec: SourceSpec): SourceSpec[] {
   const plain: Partial<SourceSpec> = {
      audio: [],
      subtitles: false,
      chapters: false,
      fragmented: false,
      appTag: false,
      origin: 0,
      trim: 0,
      stop: 0,
      hidden: 0,
      rotation: 0,
      timing: "constant",
      forced: [],
      extra: "",
      openGop: false,
      bframes: 0,
      pixel: "yuv420p",
      size: "176x144",
      rate: "30",
   };
   const differs = Object.entries(plain).filter(([key, value]) => JSON.stringify(spec[key as keyof SourceSpec] ?? value) !== JSON.stringify(value));
   const result = differs.map(([key, value]) => ({ ...spec, [key]: value }));
   if (spec.audio.length > 1) result.push(...spec.audio.map((_, index) => ({ ...spec, audio: spec.audio.filter((_, other) => other !== index) })));
   for (const [index, track] of spec.audio.entries())
      for (const edge of ["late", "early"] as const)
         if (track[edge]) result.push({ ...spec, audio: spec.audio.map((item, other) => (other === index ? { ...item, [edge]: 0 } : item)) });
   if (spec.forced.length > 1) result.push(...spec.forced.map((_, index) => ({ ...spec, forced: spec.forced.filter((_, other) => other !== index) })));
   return result;
}

function timingFilter(spec: SourceSpec): string {
   const [num, den] = spec.rate.split("/").map(Number);
   const step = `${den ?? 1}/${num}`;
   const frame = `N*${step}`;
   const middle = Math.floor(spec.frames / 2);
   const times: Record<SourceSpec["timing"], string> = {
      constant: frame,
      jitter: `(N+0.35*sin(N*1.7))*${step}+0.4*${step}`,
      dropped: `(N+floor(N/7)+floor(N/11)*2)*${step}`,
      pause: `${frame}+gte(N,${middle})*1.37`,
      slowing: `${frame}+max(0,N-${middle})*${step}`,
   };
   return `settb=1/90000,setpts='(${times[spec.timing]})/TB'`;
}

function videoArguments(spec: SourceSpec): string[] {
   const gop = String(spec.gop);
   const open = spec.openGop ? 1 : 0;
   const extra = (...params: string[]) => [...params, spec.extra].filter(Boolean).join(":");
   const alternate = spec.extra === "alt-ref" ? ["-auto-alt-ref", "1", "-lag-in-frames", "16"] : ["-auto-alt-ref", "0", "-lag-in-frames", "0"];
   const encoders: Record<SourceSpec["codec"], string[]> = {
      h264: [
         ...["libx264", "-preset", "veryfast", "-crf", "23", "-bf", String(spec.bframes)],
         ...["-x264-params", extra(`keyint=${gop}`, "scenecut=0", `open-gop=${open}`)],
      ],
      hevc: [
         ...["libx265", "-preset", "ultrafast", "-crf", "23", "-x265-params"],
         extra(
            `keyint=${gop}`,
            `min-keyint=${gop}`,
            "scenecut=0",
            `open-gop=${open}`,
            `bframes=${spec.bframes}`,
            "rc-lookahead=20",
            "pools=2",
            "log-level=error"
         ),
      ],
      av1:
         spec.extra === "svt"
            ? ["libsvtav1", "-preset", "11", "-crf", "35", "-g", gop, "-svtav1-params", "lp=2"]
            : ["libaom-av1", "-cpu-used", "8", "-crf", "35", "-b:v", "0", "-g", gop, "-lag-in-frames", "12"],
      vp9: ["libvpx-vp9", "-deadline", "good", "-cpu-used", "5", "-crf", "35", "-b:v", "0", "-g", gop, ...alternate],
      vp8: ["libvpx", "-deadline", "good", "-cpu-used", "5", "-crf", "20", "-b:v", "1M", "-g", gop, ...alternate],
      mpeg4: ["mpeg4", "-q:v", "4", "-g", gop, "-bf", String(spec.bframes)],
      mpeg2video: [
         "mpeg2video",
         "-q:v",
         "4",
         "-g",
         String(Math.min(spec.gop, 30)),
         "-bf",
         String(spec.bframes),
         ...(open ? [] : ["-flags", "+cgop", "-sc_threshold", "1000000000"]),
      ],
   };
   return ["-c:v", ...encoders[spec.codec]];
}

const subtitleFile = (seconds: number) => {
   const time = (value: number) => new Date(Math.round(value * 1000)).toISOString().slice(11, 23).replace(".", ",");
   return Array.from(
      { length: Math.ceil(seconds / 0.7) },
      (_, index) => `${index + 1}\n${time(index * 0.7)} --> ${time(index * 0.7 + 0.5)}\nLine ${index + 1}\n`
   ).join("\n");
};
const chapterFile = (seconds: number) =>
   [0, 1, 2]
      .map(
         (index) =>
            `[CHAPTER]\nTIMEBASE=1/1000\nSTART=${Math.round((index * seconds * 1000) / 3)}\nEND=${Math.round(((index + 1) * seconds * 1000) / 3)}\ntitle=Part ${index + 1}\n`
      )
      .join("");

/** Shortens the edits of every track and nothing else. FFmpeg writes edit lists that run to the end. */
async function hideEnd(path: string, seconds: number): Promise<void> {
   const data = await readFile(path);
   const boxes = (type: string) => {
      const found: number[] = [];
      for (let at = data.indexOf(type); at >= 0; at = data.indexOf(type, at + 4)) found.push(at + 4);
      return found;
   };
   const movie = boxes("mvhd")[0]!;
   const length = data.readUInt32BE(movie + 16) - Math.round(seconds * data.readUInt32BE(movie + 12));
   data.writeUInt32BE(length, movie + 16);
   for (const track of boxes("tkhd")) data.writeUInt32BE(Math.min(length, data.readUInt32BE(track + 20)), track + 20);
   for (const list of boxes("elst"))
      for (let entry = 0, left = length; entry < data.readUInt32BE(list + 4); entry++) {
         const at = list + 8 + entry * 12;
         const kept = Math.min(left, data.readUInt32BE(at));
         data.writeUInt32BE(kept, at);
         left -= kept;
      }
   await writeFile(path, data);
}

const building = new Map<string, Promise<string>>();
/** Writes the file a spec describes, once per folder. */
export function buildSource(spec: SourceSpec, folder: string): Promise<string> {
   const id = createHash("sha256").update(JSON.stringify(spec)).digest("hex").slice(0, 16);
   const path = join(folder, `${id}${spec.container}`);
   let pending = building.get(path);
   if (!pending) {
      pending = existsSync(path) ? Promise.resolve(path) : writeSource(spec, folder, id, path);
      building.set(path, pending);
   }
   return pending;
}
async function writeSource(spec: SourceSpec, folder: string, id: string, path: string): Promise<string> {
   const [num, den] = spec.rate.split("/").map(Number);
   const seconds = (spec.frames * (den ?? 1)) / num!;
   const scratch = (name: string) => join(folder, `${id}-${name}`);
   const inputs = ["-f", "lavfi", "-i", `testsrc2=size=${spec.size}:rate=${spec.rate}`];
   // Noise makes every audio packet different, so a misplaced one cannot pass for its neighbour.
   for (const [index, track] of spec.audio.entries())
      inputs.push(
         ...(track.late ? ["-itsoffset", String(track.late)] : []),
         ...["-f", "lavfi", "-t", Math.max(0.3, seconds - track.late - track.early).toFixed(3)],
         ...["-i", `anoisesrc=seed=${index + 1}:amplitude=0.3:color=pink:sample_rate=48000,aformat=channel_layouts=${index % 2 ? "mono" : "stereo"}`]
      );
   const texts: string[] = [];
   let next = 1 + spec.audio.length;
   const maps = ["-map", "0:v", ...spec.audio.flatMap((_, index) => ["-map", `${index + 1}:a`])];
   if (spec.subtitles) {
      const file = scratch("subtitles.srt");
      await writeFile(file, subtitleFile(seconds));
      texts.push(file);
      inputs.push("-i", file);
      maps.push("-map", `${next++}:s`, "-metadata:s:s:0", "language=nld");
   }
   if (spec.chapters) {
      const file = scratch("chapters.txt");
      await writeFile(file, `;FFMETADATA1\n${chapterFile(seconds)}`);
      texts.push(file);
      inputs.push("-f", "ffmetadata", "-i", file);
      maps.push("-map_chapters", String(next));
   }
   const flags = [...(spec.fragmented ? ["frag_keyframe", "empty_moov"] : []), ...(spec.appTag ? ["use_metadata_tags"] : [])];
   const muxer = [...(flags.length ? ["-movflags", flags.join("+")] : []), ...(spec.origin ? ["-output_ts_offset", String(spec.origin)] : [])];
   const steps: string[][] = [];
   if (spec.rotation) steps.push(["-display_rotation:v:0", String(spec.rotation)]);
   if (spec.trim) steps.push(["-ss", String(spec.trim)]);
   if (spec.stop) steps.push(["-t", String(spec.stop)]);
   const files = [...steps.map((_, index) => scratch(`step-${index}${spec.container}`)), scratch(`done${spec.container}`)];
   await runMedia("ffmpeg", [
      ...ffmpegBase,
      ...inputs,
      ...maps,
      ...[
         "-frames:v",
         String(spec.frames),
         "-vf",
         timingFilter(spec),
         "-fps_mode",
         "passthrough",
         "-enc_time_base:v",
         steady(spec.container) || ["mpeg4", "mpeg2video"].includes(spec.codec) ? `${den ?? 1}:${num}` : "1:90000",
      ],
      ...videoArguments(spec),
      ...["-pix_fmt", spec.pixel, "-threads:v", "2"],
      ...(spec.forced.length ? ["-force_key_frames", `expr:${spec.forced.map((frame) => `eq(n,${frame})`).join("+")}`] : []),
      ...spec.audio.flatMap((track, index) => [
         ...audioArguments(track.codec, index),
         `-metadata:s:a:${index}`,
         `language=${["eng", "deu", "fra"][index]}`,
         `-metadata:s:a:${index}`,
         `title=Track ${index + 1}`,
      ]),
      ...(spec.subtitles ? ["-c:s", isMp4(spec.container) ? "mov_text" : "srt"] : []),
      ...["-metadata", "title=Random cut", "-metadata", "comment=Keep me", ...(spec.appTag ? ["-metadata", "saved_by=Some recorder"] : [])],
      ...(steps.length ? [] : muxer),
      files[0]!,
   ]);
   for (const [index, step] of steps.entries())
      await runMedia("ffmpeg", [
         ...ffmpegBase,
         ...step,
         "-i",
         files[index]!,
         ...["-map", "0", "-map", "-0:d?", "-c", "copy"],
         ...(index === steps.length - 1 ? muxer : []),
         files[index + 1]!,
      ]);
   if (spec.hidden && !spec.fragmented) await hideEnd(files.at(-1)!, spec.hidden);
   await rename(files.at(-1)!, path);
   await Promise.all([...files.slice(0, -1), ...texts].map((file) => rm(file, { force: true })));
   return path;
}
