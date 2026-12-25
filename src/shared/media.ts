/** Short audio reads keep cold scrubbing from competing with video for a long disk read. */
export const scrubChunkSeconds = 5;

export interface MediaStream {
   sampleRate?: number;
   channels?: number;
   channelLayout?: string;
   sampleAspectRatio?: string;
   startTime?: number;
   index: number;
   type: string;
   codec: string;
   title: string;
   language: string;
   width: number;
   height: number;
   pixelFormat: string;
   profile: string;
   timeBase: string;
   frameRate: number;
   colorTransfer: string;
   colorPrimaries: string;
   colorSpace: string;
   colorRange: string;
   chromaLocation: string;
   rotation: number;
   fieldOrder: string;
   masterDisplay: string;
   maxCll: string;
   dynamicHdr: boolean;
   attachedPicture: boolean;
   /** Frames the decoder holds back for reordering; 0 means decode order is display order. */
   videoDelay?: number;
   /** WebCodecs codec string, when the stream is one WebCodecs can describe. */
   webCodec?: string;
   /** Base64 avcC/hvcC/vpcC record for WebCodecs, absent for start-code streams. */
   description?: string;
   /** MP4 chapter text track; chapters are rewritten separately, so it is never copied as data. */
   chapterTrack?: boolean;
   timecodeTrack?: boolean;
   disposition: Record<string, number>;
}
/**
 * The primary video's clock. Source times are integer ticks of `num/den` seconds counted from the
 * container start, which sits at `origin` ticks on the stream's own clock. Frame times are exact.
 */
export interface Clock {
   num: number;
   den: number;
   origin: number;
}
export function secondsAt(clock: Clock, ticks: number): number {
   return (ticks * clock.num) / clock.den;
}
export function ticksAt(clock: Clock, seconds: number): number {
   return Math.round((seconds * clock.den) / clock.num);
}
export interface MediaSource {
   primaryVideoIndex?: number;
   clock: Clock;
   videoInterval?: { start: number; end: number };
   id: string;
   path: string;
   name: string;
   directory: string;
   extension: string;
   exportExtension: string;
   /** Container extent, including delayed tracks and audio beyond the final picture. */
   duration: number;
   /** Set when the file ends early, such as a broken download: the length it should have had. */
   statedDuration?: number;
   size: number;
   modified: number;
   streams: MediaStream[];
   url: string;
   chapters: { start: number; end: number; title: string; tags?: Record<string, string> }[];
}
/**
 * Where the open video's original file is now. `protected` means AttaCut holds a snapshot,
 * so editing and exporting continue whatever happens to the original.
 */
export interface SourceFileStatus {
   sourceId: string;
   state: "present" | "missing" | "changed";
   path: string;
   name: string;
   directory: string;
   protected: boolean;
}
interface FolderFile {
   path: string;
   name: string;
}
export interface FolderNeighbors {
   previous: FolderFile | null;
   next: FolderFile | null;
   position: number | null;
   count: number;
}
/** A detected stretch of source time to remove. Starts are inclusive, ends exclusive. */
export interface DetectedRange {
   start: number;
   end: number;
}
export type RangeDetection = { kind: "silence"; audioIndex: number; noise: number; minimum: number } | { kind: "black"; minimum: number };
export function audioStreams(source: Pick<MediaSource, "streams">): MediaStream[] {
   return source.streams.filter((stream) => stream.type === "audio");
}
export function primaryVideo(source: Pick<MediaSource, "streams" | "primaryVideoIndex">): MediaStream | undefined {
   return source.primaryVideoIndex === undefined
      ? source.streams.find((stream) => stream.type === "video" && !stream.attachedPicture)
      : source.streams.find((stream) => stream.index === source.primaryVideoIndex);
}
export interface ScrubAudio {
   start: number;
   sampleRate: number;
   channels: number;
   pcm: ArrayBuffer;
}
/** Timeline waveform resolution and the decimated levels built from it. The finest level
    keeps one min/max pair per millisecond; each coarser level folds ten of the level below. */
export const waveformLevels = [1000, 100, 10, 1];
/** Bound fine peaks to 24 MB. Zero means even one bucket per second exceeds that budget. */
export function waveformResolution(duration: number): number {
   return waveformLevels.find((rate) => Math.ceil(duration * rate) <= 8_000_000) ?? 0;
}
/** Pictures one skimming request can ask for. */
export const skimLimit = 128;
