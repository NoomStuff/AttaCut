import { nameTokens } from "../../../shared/filename";
import type { NameToken } from "../../../shared/filename";

export interface PatternSuggestions {
   tokens: NameToken[];
   /** The part of the pattern that a picked token replaces. */
   from: number;
   to: number;
}

/** Tokens that finish the one being typed at the caret, matched by their code first and then by any word of their label. */
export function patternSuggestions(pattern: string, caret: number): PatternSuggestions | null {
   const typed = /\{([a-z ]*)$/i.exec(pattern.slice(0, caret));
   if (!typed) return null;
   const query = typed[1]!.toLowerCase();
   const byCode = nameTokens.filter(({ token }) => token.slice(1).startsWith(query));
   const byLabel = nameTokens.filter(({ label }) => ` ${label.toLowerCase()}`.includes(` ${query}`));
   const tokens = [...new Set([...byCode, ...byLabel])];
   const rest = /^[a-z]*\}/i.exec(pattern.slice(caret))?.[0].length ?? 0;
   return tokens.length ? { tokens, from: typed.index, to: caret + rest } : null;
}
