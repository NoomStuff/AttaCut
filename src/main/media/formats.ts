import type { MediaStream, MediaSource } from "../../shared/types.ts";

export const videoExtensions = [
   "mp4",
   "mov",
   "mkv",
   "webm",
   "avi",
   "m4v",
   "ts",
   "mts",
   "m2ts",
   "mpg",
   "mpeg",
   "m2v",
   "vob",
   "flv",
   "wmv",
   "asf",
   "ogv",
   "mxf",
   // Broad list: ffprobe checks the content when a file opens.
   "3gp",
   "3g2",
   "f4v",
   "m1v",
   "mpe",
   "m2p",
   "m2t",
   "mod",
   "tod",
   "vro",
   "divx",
   "dv",
   "ogm",
   "wtv",
   "dvr-ms",
   "mjpg",
   "h264",
   "264",
   "h265",
   "265",
   "hevc",
   "qt",
   "tp",
   "trp",
   "ivf",
   "nut",
];
const intraCodecs = new Set([
   "prores",
   "dnxhd",
   "mjpeg",
   "mjpegb",
   "dvvideo",
   "rawvideo",
   "v210",
   "cfhd",
   "huffyuv",
   "ffvhuff",
   "utvideo",
   "ffv1",
   "magicyuv",
   "lagarith",
   "fraps",
   "sheervideo",
   "png",
   "qtrle",
   "rpza",
   "smc",
   "8bps",
   "r10k",
   "r210",
   "v410",
   "v308",
   "v408",
   "avrp",
]);
export function isIntraCodec(codec: string): boolean {
   return intraCodecs.has(codec);
}
/** Encoders that can reproduce an interlaced field structure for boundary sections. */
export function supportsInterlacedEncoding(codec: string): boolean {
   return ["h264", "hevc", "mpeg2video"].includes(codec);
}
/** Matroska-family muxers silently drop data streams, so telemetry is kept only in MP4-family outputs. */
export function containerKeepsData(extension: string): boolean {
   return isMp4Container(extension);
}
export function outputExtension(source: Pick<MediaSource, "extension">): string {
   const extension = source.extension.toLowerCase();
   if ([".mp4", ".m4v", ".mov", ".mkv", ".webm"].includes(extension)) return extension;
   return ".mkv";
}
export function isMp4Container(extension: string): boolean {
   return [".mp4", ".mov", ".m4v"].includes(extension.toLowerCase());
}
/**
 * MP4-family muxer flags. Reverse-DNS keys such as com.apple.quicktime.make survive only in the mdta
 * form, which other tools read less often, so it is used only when the source has such keys.
 */
export function movFlags(tags: Record<string, string>, converting: boolean): string {
   const keys = Object.keys(tags).some((key) => key.includes("."));
   return `${converting ? "+faststart" : ""}${keys ? "+use_metadata_tags" : ""}`;
}
/** Apple's decoders require HEVC tagged hvc1. */
export function videoTag(video: MediaStream, extension: string, converting: boolean): string | undefined {
   return converting && isMp4Container(extension) && video.codec === "hevc" ? "hvc1" : undefined;
}

/** What the engine needs to encode frames that join a copied stream. */
export interface EncoderConfig {
   name: string;
   pixelFormat?: string;
   options?: Record<string, string>;
   qscale?: number;
   maxBFrames?: number;
   /** Longest distance between keyframes, in frames. */
   keyframes?: number;
   interlacedDct?: boolean;
   /** Encoder clock, for codecs that cannot count in the source's ticks. */
   timeBase?: [number, number];
}
function isInterlaced(video: MediaStream): boolean {
   return Boolean(video.fieldOrder) && !["unknown", "progressive"].includes(video.fieldOrder);
}
function topFieldFirst(video: MediaStream): boolean {
   return !["bb", "tb"].includes(video.fieldOrder);
}
/**
 * Encoded boundary frames must not reorder more than the source does, because the joined stream
 * keeps one decode delay; so encoders run without B-frames. Fast presets at a low quantizer keep
 * boundaries visually identical to their neighbours; they cost bitrate only for the few encoded frames.
 */
export function encoderConfig(video: MediaStream): EncoderConfig | null {
   const rgbH264 = video.codec === "h264" && video.pixelFormat === "gbrp";
   // libx264rgb accepts packed 8-bit RGB. Repacking gbrp preserves its samples;
   // higher-depth RGB cannot use this encoder without losing precision.
   if (video.codec === "h264" && video.pixelFormat.startsWith("gbr") && !rgbH264) return null;
   const pixelFormat = rgbH264 ? "rgb24" : video.pixelFormat;
   // These encoders count time in frames, and MPEG-1/2 accept only their standard rates.
   const clock = video.frameRate > 0 ? { timeBase: frameClock(video.frameRate) } : {};
   const simple = (name: string, extra: Partial<EncoderConfig> = {}): EncoderConfig => ({ name, pixelFormat, qscale: 2, maxBFrames: 0, ...clock, ...extra });
   // A decoder sizes its reorder buffer from the first parameter sets it reads. Without extradata those are the
   // encoder's, so encoded frames declare the source's B-frame delay or the copied frames after them come out of order.
   const delay = Math.min(video.videoDelay ?? 0, 2);
   switch (video.codec) {
      case "h264":
         return {
            name: rgbH264 ? "libx264rgb" : "libx264",
            pixelFormat,
            maxBFrames: delay,
            options: {
               preset: "superfast",
               crf: "16",
               "x264-params": [
                  "open-gop=0",
                  "repeat-headers=1",
                  ...(isInterlaced(video) ? ["interlaced=1", topFieldFirst(video) ? "tff=1" : "bff=1"] : []),
               ].join(":"),
            },
         };
      case "hevc":
         return {
            name: "libx265",
            pixelFormat,
            maxBFrames: 0,
            options: {
               preset: "superfast",
               crf: "16",
               "x265-params": [
                  "open-gop=0",
                  "repeat-headers=1",
                  "log-level=error",
                  "pools=4",
                  "bframes=0",
                  ...(isInterlaced(video) ? ["interlaced=1"] : []),
                  ...(video.masterDisplay ? [`master-display=${video.masterDisplay}`] : []),
                  ...(video.maxCll ? [`max-cll=${video.maxCll}`] : []),
               ].join(":"),
            },
         };
      case "vp9":
         return {
            name: "libvpx-vp9",
            pixelFormat,
            options: {
               deadline: "realtime",
               "cpu-used": "6",
               crf: "16",
               b: "0",
               "row-mt": "1",
               "tile-columns": "2",
               "tile-rows": "1",
               "auto-alt-ref": "0",
               "lag-in-frames": "0",
            },
         };
      case "vp8":
         return { name: "libvpx", pixelFormat, options: { deadline: "good", "cpu-used": "4", crf: "6", b: "8M", "auto-alt-ref": "0", "lag-in-frames": "0" } };
      case "av1":
         return {
            name: "libaom-av1",
            pixelFormat,
            options: { usage: "realtime", "cpu-used": "8", crf: "12", b: "0", "row-mt": "1", "tile-columns": "1", "tile-rows": "1", "lag-in-frames": "0" },
         };
      case "mpeg4":
         // The decoder also keeps the first VOL header it reads, the source's.
         return simple("mpeg4", { maxBFrames: delay });
      case "mpeg2video":
         return simple("mpeg2video", isInterlaced(video) ? { interlacedDct: true } : {});
      case "mpeg1video":
      case "wmv2":
      case "wmv1":
         return simple(video.codec);
      case "msmpeg4v2":
      case "msmpeg4v3":
         return simple(video.codec === "msmpeg4v3" ? "msmpeg4" : "msmpeg4v2");
      case "h263":
         return { name: "h263", pixelFormat, qscale: 2, ...clock };
      case "ffv1":
         return { name: "ffv1", pixelFormat, options: { level: "3" } };
      default:
         return null;
   }
}
/** How a cropped video is encoded: every frame of it, so for size and speed rather than for joining a few frames to a copy. */
export function cropEncoderConfig(video: MediaStream): EncoderConfig | null {
   const base = encoderConfig(video);
   if (!base) return null;
   const params = (key: string, extra: string) =>
      [...base.options![key]!.split(":").filter((item) => !/^(repeat-headers|bframes|pools)=/.test(item)), extra].join(":");
   switch (video.codec) {
      case "h264":
         return { ...base, maxBFrames: 3, options: { preset: "veryfast", crf: "18", "x264-params": params("x264-params", "bframes=3") } };
      case "hevc":
         return { ...base, maxBFrames: 3, options: { preset: "superfast", crf: "18", "x265-params": params("x265-params", "bframes=3") } };
      case "vp9":
         return { ...base, options: { ...base.options, deadline: "good", "cpu-used": "4", crf: "24" } };
      case "av1":
         return { ...base, keyframes: 240, options: { ...base.options, crf: "22", "cpu-used": "7" } };
      default:
         return base;
   }
}
/** A frame-rate clock MPEG-4 Part 2 accepts: its time increments must fit 16 bits. */
function frameClock(rate: number): [number, number] {
   const ntsc = Math.abs(rate * 1.001 - Math.round(rate * 1.001)) < 0.001;
   return ntsc ? [1001, Math.round(rate * 1.001) * 1000] : [1, Math.round(rate)];
}
