import type { AudioSelectionPreference, MediaStream } from "../../../shared/types";

export { resolveAudioSelection } from "../../../shared/audio-selection";

const key = (value: string) => value.trim().toLocaleLowerCase();

export function rememberAudioSelection(tracks: MediaStream[], selected: number[], allForSingle = false): AudioSelectionPreference {
   if ((tracks.length > 1 || (allForSingle && tracks.length === 1)) && selected.length === tracks.length)
      return { mode: "all", sourceTrackCount: tracks.length, tracks: [] };
   return {
      mode: "tracks",
      sourceTrackCount: tracks.length,
      tracks: tracks.flatMap((track, position) =>
         selected.includes(track.index) ? [{ position, title: track.title.trim(), language: track.language.trim() }] : []
      ),
   };
}

export function audioTrackLabel(track: MediaStream, position: number): string {
   const language = ["und", "unknown", "unspecified"].includes(key(track.language)) ? "" : track.language;
   const details = [track.title || `Track ${position + 1}`, language].filter(Boolean);
   return details.join(" · ");
}

/** Silence detection reads one track: the first one the export includes, else the default track. */
export function analysisAudioTrack(tracks: MediaStream[], exported: readonly number[]): { index: number; label: string | null } | null {
   const chosen = tracks.findIndex((track) => exported.includes(track.index));
   const position =
      chosen >= 0
         ? chosen
         : Math.max(
              0,
              tracks.findIndex((track) => track.disposition["default"] === 1)
           );
   const track = tracks[position];
   if (!track) return null;
   return { index: track.index, label: tracks.length > 1 ? audioTrackLabel(track, position) : null };
}
