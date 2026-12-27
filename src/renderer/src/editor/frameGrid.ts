import { lowerBound } from "../../../shared/sorted";
import type { Clip } from "../../../shared/types";

/** Clock noise around a frame's start. The shortest real frames are many times longer. */
const slack = 0.0001;

/** Where the source's frames start and end. They can differ in length, and the picture can start after the sound. */
export class FrameGrid {
   private readonly frames: ArrayLike<number>;
   protected readonly duration: number;
   constructor(frames: ArrayLike<number>, duration: number) {
      this.frames = frames;
      this.duration = duration;
   }
   get first(): number {
      return Math.max(0, this.at(0) ?? 0);
   }
   /** It can stay up for longer than the others, as sound often outlasts the picture. */
   get last(): number {
      return Math.max(0, this.at(this.length - 1) ?? 0);
   }
   protected get length(): number {
      return this.frames.length;
   }
   protected at(index: number): number | undefined {
      return this.frames[index];
   }
   protected index(time: number): number {
      return lowerBound(this.frames, time + slack, true) - 1;
   }
   /** The start of the frame on screen at `time`. Before the first one that is the start of the source. */
   start(time: number): number {
      return Math.max(0, this.at(this.index(time)) ?? 0);
   }
   /** Where the frame on screen at `time` makes way for the next one. */
   end(time: number): number {
      return this.at(this.index(time) + 1) ?? this.duration;
   }
   nearest(time: number): number {
      const [start, end] = [this.start(time), this.end(time)];
      return time - start <= end - time ? start : end;
   }
   /** Whether `time` is the end of a frame while the frame on screen, `shown`, is that one and not the next. */
   endsAt(time: number, shown: number | null): boolean {
      return shown !== null && shown < time && this.nearest(time) === time;
   }
   /** The next edge in one direction. */
   step(time: number, direction: -1 | 1): number {
      return direction > 0 ? this.end(time) : this.start(time - 2 * slack);
   }
   count(from: number, to: number): number {
      const position = (time: number) => (time >= this.duration - slack ? this.length : Math.max(0, this.index(time)));
      return Math.abs(position(to) - position(from));
   }
   /** The shortest a clip can get by moving one of its sides: the frame at the other side. */
   floor(clip: Clip, side: "start" | "end"): number {
      return side === "end" ? this.end(Math.max(clip.start, this.first)) - clip.start : clip.end - this.step(clip.end, -1);
   }
}

/** Evenly spaced frames, for as long as the real ones are not known. A long recording has millions, so they are computed. */
export class EvenFrameGrid extends FrameGrid {
   private readonly frameStep: number;
   constructor(duration: number, frameStep: number) {
      super([], duration);
      this.frameStep = frameStep;
   }
   protected override get length(): number {
      return Math.max(1, Math.ceil(this.duration / this.frameStep - 0.001));
   }
   protected override at(index: number): number | undefined {
      return index >= 0 && index < this.length ? index * this.frameStep : undefined;
   }
   protected override index(time: number): number {
      return Math.min(this.length - 1, Math.floor((time + slack) / this.frameStep));
   }
}
