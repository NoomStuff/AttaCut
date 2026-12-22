import type { WaveformView, WaveformWindow } from "./waveform-renderer";

/** The outline's width, which bands stay clear of. */
const outline = 2;

/**
 * A clip path for a picture that shows audio outside the clips as they are now, or null while it fits.
 * Pictures arrive late, so without the cut a shrinking clip leaves its waveform hanging outside for a moment.
 */
export function cutToClips(shown: WaveformView, { from, pixelsPerSecond, width, clips }: WaveformWindow, ratio: number): string | null {
   const to = from + width / pixelsPerSecond;
   const slack = (outline + 0.01) / pixelsPerSecond;
   let index = 0;
   const fits = shown.bands.every((band) => {
      const start = Math.max(from, band.from);
      const end = Math.min(to, band.to);
      if (end <= start) return true;
      while (index < clips.length && clips[index]!.to + slack < end) index++;
      const clip = clips[index];
      return !!clip && clip.from - slack <= start;
   });
   if (fits) return null;
   const height = shown.height / ratio;
   const outlines = clips
      .filter((clip) => clip.to > from && clip.from < to)
      .map((clip) => {
         const left = (clip.from - from) * pixelsPerSecond;
         const right = (clip.to - from) * pixelsPerSecond;
         const [start, end] = clip.corners.map((corner) => Math.min(corner / ratio, (right - left) / 2)) as [number, number];
         return `M${left + start} 0H${right - end}A${end} ${end} 0 0 1 ${right} ${end}V${height - end}A${end} ${end} 0 0 1 ${right - end} ${height}H${left + start}A${start} ${start} 0 0 1 ${left} ${height - start}V${start}A${start} ${start} 0 0 1 ${left + start} 0Z`;
      });
   return outlines.length ? `path("${outlines.join("")}")` : "inset(50%)";
}
