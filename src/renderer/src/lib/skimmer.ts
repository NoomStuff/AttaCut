import type { MediaSource } from "../../../shared/types";
import { Stills } from "./stills";

/** The time under the pointer, shared between the timeline that sets it and the preview that shows it. */
export class Skimmer {
   readonly stills: Stills;
   private time: number | null = null;
   private readonly listeners = new Set<() => void>();
   constructor(source: MediaSource) {
      this.stills = new Stills(source, 960, 80);
   }
   get = () => this.time;
   set(time: number | null): void {
      if (time === this.time) return;
      this.time = time;
      if (time !== null) this.stills.want([time]);
      for (const listener of this.listeners) listener();
   }
   subscribe = (listener: () => void): (() => void) => {
      this.listeners.add(listener);
      return () => this.listeners.delete(listener);
   };
}
