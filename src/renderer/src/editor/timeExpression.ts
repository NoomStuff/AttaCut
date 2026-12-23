import { formatTime } from "../../../shared/time";

export interface TimeContext {
   /** What the field holds now. A leading operator, as in "+5", works on this. */
   value: number;
   start: number;
   end: number;
   playhead: number;
   frameRate: number | null;
}

const units: Record<string, number> = { h: 3600, m: 60, s: 1, ms: 0.001 };
const amount = String.raw`(?:\d+\.?\d*|\.\d+)`;
const unitAmount = new RegExp(String.raw`(${amount})\s*(ms|milliseconds?|h|hrs?|hours?|m|mins?|minutes?|s|secs?|seconds?|f|fr|frames?)(?![a-z])`, "y");
const clock = /[\d.:]+/y;
const name = /[a-z]+/y;

function unitSeconds(unit: string, frameRate: number | null): number | null {
   if (unit.startsWith("f")) return frameRate && 1 / frameRate;
   return units[unit === "ms" || unit.startsWith("milli") ? "ms" : unit[0]!]!;
}

/** Reads 83.45, 1:23.45, :30, 1:02:03 and 1:02:03:12, whose last part counts frames. */
function parseClock(text: string, frameRate: number | null): number | null {
   // A number pad has no colon, so 1.23.45 stands for 1:23.45.
   const colons = text.includes(":") ? text : text.replace(/\.(?=.*\.)/g, ":");
   const parts = colons.replace(/^:/, "0:").replace(/:$/, ":0").split(":");
   if (parts.some((part, index) => !(index < parts.length - 1 ? /^\d+$/ : /^(\d+\.?\d*|\.\d+)$/).test(part))) return null;
   const values = parts.map(Number);
   if (values.length > 4 || !/\d/.test(text)) return null;
   const frames = values.length === 4 ? values.pop()! : 0;
   if (frames && !frameRate) return null;
   return values.reduce((sum, part) => sum * 60 + part, 0) + (frames && frames / frameRate!);
}

/** Works out what was typed into a time field: a time in nearly any notation, or a sum of them. Null when it makes no sense. */
export function evaluateTime(typed: string, context: TimeContext): number | null {
   const text = typed
      .normalize("NFKC")
      .toLowerCase()
      .replace(/^\s*(t\s*)?=/, "")
      .replace(/[\u2212\u2013\u2014]/g, "-")
      .replace(/[\u00d7\u00b7]|(?<![a-z])x(?![a-z])/g, "*")
      .replace(/[\u00f7]/g, "/")
      .replace(/,/g, ".")
      .replace(/;/g, ":")
      // "1 23.4" is 1:23.4.
      .replace(/(\d)\s+(?=[\d.])/g, "$1:")
      .trim()
      // An unfinished sum counts for what is there already.
      .replace(/[\s+\-*/(]+$/, "");
   const names: Record<string, number> = {
      start: context.start,
      end: context.end,
      length: context.end - context.start,
      duration: context.end - context.start,
      playhead: context.playhead,
      now: context.playhead,
   };
   let at = 0;
   const skip = () => {
      while (text[at] === " ") at++;
   };
   const take = (characters: string) => {
      skip();
      return at < text.length && characters.includes(text[at]!) ? text[at++]! : null;
   };
   const match = (pattern: RegExp) => {
      skip();
      pattern.lastIndex = at;
      const found = pattern.exec(text);
      if (found) at = pattern.lastIndex;
      return found;
   };
   const time = (): number => {
      let total: number | null = null;
      let smallest = Infinity;
      for (let found = match(unitAmount); found; found = match(unitAmount)) {
         const seconds = unitSeconds(found[2]!, context.frameRate);
         if (seconds === null) return NaN;
         total = (total ?? 0) + Number(found[1]) * seconds;
         smallest = seconds;
      }
      const digits = match(clock)?.[0];
      if (digits === undefined) return total ?? names[match(name)?.[0] ?? ""] ?? NaN;
      // In "1m30" the 30 is in the next unit down.
      if (total !== null) return smallest >= 60 ? total + (Number(digits) * smallest) / 60 : NaN;
      // The field shows a rounded time, so adding to that text must not lose the exact one.
      if (digits === formatTime(context.value)) return context.value;
      return parseClock(digits, context.frameRate) ?? NaN;
   };
   const factor = (): number => {
      const sign = take("+-");
      if (sign) return sign === "-" ? -factor() : factor();
      if (!take("(")) return time();
      const inner = sum();
      skip();
      return take(")") || at === text.length ? inner : NaN;
   };
   const product = (left: number): number => {
      for (let operator = take("*/"); operator; operator = take("*/")) left = operator === "*" ? left * factor() : left / factor();
      return left;
   };
   const sum = (left = product(factor())): number => {
      for (let operator = take("+-"); operator; operator = take("+-")) {
         const right = product(factor());
         left = operator === "+" ? left + right : left - right;
      }
      return left;
   };
   if (!text) return null;
   const result = /^[+\-*/]/.test(text) ? sum(product(context.value)) : sum();
   return at === text.length && Number.isFinite(result) ? result : null;
}
