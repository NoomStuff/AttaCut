import { describe, expect, it } from "vitest";
import type { AudioSelectionPreference, MediaStream } from "../../../shared/types";
import { rememberAudioSelection, resolveAudioSelection } from "./audioSelection";

const track = (index: number, title: string, language = "") => ({ index, title, language, disposition: {}, type: "audio" }) as MediaStream;

describe("audio selection memory", () => {
   it("defaults playback to one track and export to every track", () => {
      const tracks = [track(1, "Game"), track(2, "Mic")];
      const preference: AudioSelectionPreference = { mode: "default", sourceTrackCount: 0, tracks: [] };
      expect(resolveAudioSelection(tracks, preference)).toEqual([1]);
      expect(resolveAudioSelection(tracks, preference, true)).toEqual([1, 2]);
   });
   it("preserves every export track when a saved subset cannot match a new layout", () => {
      const saved = rememberAudioSelection([track(1, "Game"), track(2, "Mic")], [2]);
      expect(resolveAudioSelection([track(3, "Main"), track(4, "Alt"), track(5, "Voice")], saved, true)).toEqual([3, 4, 5]);
   });
});
