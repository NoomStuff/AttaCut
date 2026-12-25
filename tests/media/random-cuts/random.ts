/** Seeded choices, so a case number always describes the same export. */
export class Random {
   private state: number;
   constructor(seed: number) {
      this.state = seed >>> 0;
   }
   /** mulberry32: a number in [0, 1). */
   next(): number {
      this.state = (this.state + 0x6d2b79f5) >>> 0;
      let value = this.state;
      value = Math.imul(value ^ (value >>> 15), value | 1);
      value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
      return ((value ^ (value >>> 14)) >>> 0) / 2 ** 32;
   }
   chance(probability: number): boolean {
      return this.next() < probability;
   }
   /** A whole number from `low` up to and including `high`. */
   between(low: number, high: number): number {
      return low + Math.floor(this.next() * (high - low + 1));
   }
   pick<T>(values: readonly T[]): T {
      return values[Math.floor(this.next() * values.length)]!;
   }
}
