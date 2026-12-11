export interface PaletteEntry {
   label: string;
   /** Matched with a lower weight than the label, such as the command's group. */
   detail: string;
   /** Other words people may type for this entry. */
   keywords?: string;
}
export interface PaletteMatch<T extends PaletteEntry> {
   entry: T;
   /** Indexes of label characters the query matched. */
   highlight: number[];
}

const wordStart = (text: string, index: number) => index === 0 || !/[a-z0-9]/i.test(text[index - 1]!);
const range = (from: number, length: number) => Array.from({ length }, (_, offset) => from + offset);

function wordStarts(text: string, word: string): number[] {
   const found: number[] = [];
   for (let index = text.indexOf(word); index >= 0; index = text.indexOf(word, index + 1)) if (wordStart(text, index)) found.push(index);
   return found;
}

/** Word beginnings in order, as in "zin" for Zoom in: each letter starts a later word or continues the previous letter. */
function wordChunks(text: string, word: string, at = 0, previous = -1): number[] | undefined {
   if (at === word.length) return [];
   const char = word[at]!;
   const candidates = wordStarts(text, char).filter((index) => index > previous);
   if (previous >= 0 && text[previous + 1] === char) candidates.unshift(previous + 1);
   for (const index of candidates) {
      const rest = wordChunks(text, word, at + 1, index);
      if (rest) return [index, ...rest];
   }
   return undefined;
}

function scoreWord(entry: PaletteEntry, word: string): { score: number; highlight: number[] } | undefined {
   const label = entry.label.toLowerCase();
   if (label.startsWith(word)) return { score: 100, highlight: range(0, word.length) };
   const start = wordStarts(label, word)[0];
   if (start !== undefined) return { score: 80, highlight: range(start, word.length) };
   const keywords = entry.keywords?.toLowerCase() ?? "";
   if (wordStarts(keywords, word).length) return { score: 60, highlight: [] };
   const inside = label.indexOf(word);
   if (inside >= 0 && word.length > 2) return { score: 50, highlight: range(inside, word.length) };
   if (wordStarts(entry.detail.toLowerCase(), word).length) return { score: 30, highlight: [] };
   const chunks = word.length > 1 ? wordChunks(label, word) : undefined;
   // Fewer separate words read as a closer match.
   return chunks && { score: 20 - chunks.filter((index, order) => index !== chunks[order - 1]! + 1).length, highlight: chunks };
}

/** Every typed word must match. Results keep their given order among equal scores. */
export function searchPalette<T extends PaletteEntry>(entries: readonly T[], query: string): PaletteMatch<T>[] {
   const words = query.toLowerCase().split(/\s+/).filter(Boolean);
   if (!words.length) return entries.map((entry) => ({ entry, highlight: [] }));
   const scored: (PaletteMatch<T> & { score: number; order: number })[] = [];
   entries.forEach((entry, order) => {
      let score = 0;
      const highlight = new Set<number>();
      for (const word of words) {
         const match = scoreWord(entry, word);
         if (!match) return;
         score += match.score;
         match.highlight.forEach((index) => highlight.add(index));
      }
      scored.push({ entry, highlight: [...highlight].sort((a, b) => a - b), score, order });
   });
   return scored.sort((a, b) => b.score - a.score || a.order - b.order).map(({ entry, highlight }) => ({ entry, highlight }));
}
