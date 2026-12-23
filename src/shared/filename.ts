/** Only repairs invisible to the user: control characters become spaces, and outer whitespace
 * and trailing dots go, as Explorer drops them anyway. Visible problems go to {@link filenameError}. */
export function normalizeFilename(value: string): string {
   return Array.from(value, (character) => (character.charCodeAt(0) < 32 ? " " : character))
      .join("")
      .trim()
      .replace(/[\s.]+$/u, "");
}

/** Checks the name as it will be written. Never repairs visible characters: the caller shows the error and blocks export. */
export function filenameError(value: string, extension = ""): string | null {
   const name = normalizeFilename(value);
   if (!name) return "Enter a file name";
   if (/[<>:"/\\|?*]/.test(name)) return 'File names cannot contain < > : " / \\ | ? *';
   if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)) return "This file name is reserved by the filesystem";
   if (new TextEncoder().encode(outputFilename(name, extension)).length > 255) return "This file name is too long";
   return null;
}

/** Warnings never block export. */
export function filenameWarning(value: string): string | null {
   if (normalizeFilename(value).startsWith(".")) return "Names starting with a dot are hidden on macOS and Linux";
   return null;
}

export function outputFilename(value: string, extension: string): string {
   const name = normalizeFilename(value);
   return extension && !name.toLowerCase().endsWith(extension.toLowerCase()) ? `${name}${extension}` : name;
}

export function sanitizeName(value: string): string {
   const clean = Array.from(value, (character) => (character.charCodeAt(0) < 32 ? "_" : character))
      .join("")
      .replace(/[<>:"/\\|?*]/g, "_")
      .replace(/[. ]+$/, "")
      .trim();
   if (!clean || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(clean)) return `clip-${clean || "untitled"}`;
   return withinBytes(clean, 200);
}

/** Names are limited in bytes, and one character can take four. Leaves room for what a pattern adds. */
function withinBytes(value: string, limit: number): string {
   const encoder = new TextEncoder();
   let bytes = 0;
   let end = 0;
   for (const character of value) {
      bytes += encoder.encode(character).length;
      if (bytes > limit) return value.slice(0, end).trimEnd();
      end += character.length;
   }
   return value;
}

export interface NamePatternContext {
   /** Original file name without extension. */
   source: string;
   /** One-based position of the output; a combined export is the only output. */
   index: number;
   count: number;
   start: number;
   end: number;
   total: number;
   date: Date;
}

/** Filename-safe clock: minutes and seconds with thousandths, hours only past one. */
function patternTime(seconds: number): string {
   const total = Math.max(0, Math.round(seconds * 1000));
   const millisecond = total % 1000;
   const whole = (total - millisecond) / 1000;
   const hour = Math.floor(whole / 3600);
   const parts = [
      ...(hour > 0 ? [String(hour)] : []),
      String(Math.floor(whole / 60) % 60).padStart(2, "0"),
      String(whole % 60).padStart(2, "0"),
      String(millisecond).padStart(3, "0"),
   ];
   return `${parts.slice(0, -1).join("-")}.${parts.at(-1)}`;
}

export interface NameToken {
   token: string;
   label: string;
   description: string;
}
export const nameTokens: NameToken[] = [
   { token: "{source}", label: "Source name", description: "The original video's name" },
   { token: "{n}", label: "Clip number", description: "The clip's position, like 3" },
   { token: "{count}", label: "Clip amount", description: "How many clips are exporting" },
   { token: "{start}", label: "Start time", description: "Where the clip starts, like 02-35.400" },
   { token: "{end}", label: "End time", description: "Where the clip ends, like 02-40.200" },
   { token: "{duration}", label: "Clip duration", description: "How long the clip runs" },
   { token: "{total}", label: "Source duration", description: "How long the whole video runs" },
   { token: "{date}", label: "Export date", description: "The day you export, like 2026-10-03" },
];

const tokenPattern = /\{(source|n|count|start|end|duration|total|date)\}/g;

export function hasNameToken(pattern: string): boolean {
   return pattern.search(tokenPattern) >= 0;
}

/** Unknown braces pass through so mistakes stay visible. Only the source name is sanitized,
 * since it comes from a file the user did not name for this app. Replaced in one pass, so
 * braces in the source name stay as they are. */
export function applyNamePattern(pattern: string, context: NamePatternContext): string {
   const values: Record<string, () => string> = {
      source: () => sanitizeName(context.source),
      n: () => String(context.index + 1),
      count: () => String(context.count),
      start: () => patternTime(context.start),
      end: () => patternTime(context.end),
      duration: () => patternTime(context.end - context.start),
      total: () => patternTime(context.total),
      date: () => patternDate(context.date),
   };
   return normalizeFilename(pattern.replace(tokenPattern, (_, token: string) => values[token]!()));
}
function patternDate(date: Date): string {
   const month = String(date.getMonth() + 1).padStart(2, "0");
   const day = String(date.getDate()).padStart(2, "0");
   return `${date.getFullYear()}-${month}-${day}`;
}

/** Compared case-insensitively, as Windows and macOS compare file names. Two clips with one name would overwrite each other. */
export function duplicateNames(names: string[]): Set<string> {
   const counts = new Map<string, number>();
   for (const name of names) {
      const key = normalizeFilename(name).toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
   }
   return new Set([...counts].filter(([, count]) => count > 1).map(([key]) => key));
}
