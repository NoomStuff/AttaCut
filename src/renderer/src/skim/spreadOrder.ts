/** Fills the middle first, then the gaps, so a half-loaded timeline is covered evenly. */
export function spreadOrder(count: number): number[] {
   const order: number[] = [];
   const seen = new Set<number>();
   for (let step = count; step >= 1; step = Math.floor(step / 2)) {
      for (let index = Math.floor(step / 2); index < count; index += step)
         if (!seen.has(index)) {
            seen.add(index);
            order.push(index);
         }
   }
   return order;
}
