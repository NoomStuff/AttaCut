export function clamp(value: number, min: number, max: number): number {
   return Math.min(max, Math.max(min, value));
}
export function formatTime(seconds: number, precision = 2): string {
   const safe = Math.max(0, seconds);
   const factor = 10 ** precision;
   const ticks = Math.round(safe * factor);
   const hours = Math.floor(ticks / (3600 * factor));
   const minutes = Math.floor(ticks / (60 * factor)) % 60;
   const secs = (ticks % (60 * factor)) / factor;
   return `${hours ? `${hours}:` : ""}${hours ? String(minutes).padStart(2, "0") : minutes}:${secs.toFixed(precision).padStart(precision ? 3 + precision : 2, "0")}`;
}
