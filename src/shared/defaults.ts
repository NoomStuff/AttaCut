import type { Preferences } from "./preferences";

// Renderer defaults must stay independent of the main process validation library.
export const clipColorCount = 5;
/** Shared by editing, saving, and export. */
export const clipLimit = 1000;
export const undoLimit = 500;
export const recentDirectoryLimit = 6;
export const defaultPreferences: Preferences = {
   theme: "dark",
   accent: 0,
   outputDirectory: "",
   recentDirectories: [],
   keptOnly: false,
   keepPlaying: false,
   timelineFrames: false,
   autoPlay: false,
   audioScrub: true,
   skimming: false,
   snapping: false,
   holdToSnap: "Alt",
   volume: 0.7,
   resume: true,
   updateCheck: true,
   shortcuts: {},
   exportMode: "separate",
   clipNamePattern: "{source} ({n})",
   combinedNamePattern: "{source} (Trim)",
   playbackAudio: { mode: "default", sourceTrackCount: 0, tracks: [] },
   exportAudio: { mode: "default", sourceTrackCount: 0, tracks: [] },
   exportContainer: "auto",
   exportLossless: false,
   exportClipChapters: false,
   exportAdvanced: false,
   frameFormat: "png",
   frameQuality: 95,
};
