/** Codecs whose packets can be re-cut without quality loss but not concatenated as-is. */
export function isLosslessAudio(codec: string): boolean {
   return ["flac", "alac", "wavpack"].includes(codec) || codec.startsWith("pcm_");
}

export const textSubtitleCodecs = new Set(["subrip", "ass", "ssa", "mov_text", "webvtt", "text"]);

/** A chapter on the output's clock, in seconds. */
export interface ChapterMark {
   start: number;
   end: number;
   title: string;
   tags?: Record<string, string>;
}
