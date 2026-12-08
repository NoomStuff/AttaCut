export function ffconcatList(paths: string[], durations: number[]): string {
   return `ffconcat version 1.0\n${paths
      .map((path, index) => `file '${path.replaceAll("\\", "/").replaceAll("'", "'\\''")}'\nduration ${durations[index]!}`)
      .join("\n")}\n`;
}

/** Drop packets outside [start, end), in seconds on the stream's presentation clock. */
export function dropOutside(start: number, end: number): string {
   return `noise=drop='lt(pts*tb,${start})+gte(pts*tb,${end})'`;
}

/** Keep the packet that crosses `start` and the one before it, which primes the decoder, for an edit list to trim. */
export function dropBeforePreroll(start: number): string {
   return `noise=drop='lte((pts+2*duration)*tb,${start})'`;
}

/** Disposition flags for one output stream; "0" tells ffmpeg to inherit nothing. */
export function dispositionFlags(disposition: Record<string, number>): string {
   return (
      Object.entries(disposition)
         .filter(([, value]) => value === 1)
         .map(([name]) => name)
         .join("+") || "0"
   );
}

/** Codecs whose packets can be re-cut without quality loss but not concatenated as-is. */
export function isLosslessAudio(codec: string): boolean {
   return ["flac", "alac", "wavpack"].includes(codec) || codec.startsWith("pcm_");
}

export interface ChapterMark {
   start: number;
   end: number;
   title: string;
   tags?: Record<string, string>;
}

export function serializeChapters(chapters: ChapterMark[]): string {
   return `;FFMETADATA1\n${chapters
      .map(
         (chapter) =>
            `[CHAPTER]\nTIMEBASE=1/1000\nSTART=${Math.round(chapter.start * 1000)}\nEND=${Math.round(chapter.end * 1000)}\n${Object.entries({
               ...chapter.tags,
               title: chapter.title,
            })
               .map(
                  ([key, value]) =>
                     `${key.replace(/[\\=;#\n\r]/g, (character) => `\\${character}`)}=${value.replace(/[\\=;#\n\r]/g, (character) => `\\${character}`)}`
               )
               .join("\n")}\n`
      )
      .join("")}`;
}
