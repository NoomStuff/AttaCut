import { useState } from "react";
import {
   faMoon,
   faSun,
   faDesktop,
   faCheck,
   faPalette,
   faCircleHalfStroke,
   faClockRotateLeft,
   faCloudArrowDown,
   faPlay,
   faBolt,
   faFilm,
   faForward,
   faArrowPointer,
   faHeadphones,
   faFilePen,
   faFileVideo,
} from "@fortawesome/free-solid-svg-icons";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import type { Clip, MediaSource, Preferences } from "../../../shared/types";
import { CardGroup } from "./CardGroup";
import { Modal, Toggle } from "./Controls";
import { PatternEditor } from "./PatternEditor";
import { SegmentedControl } from "./SegmentedControl";
import { ShortcutSettings } from "./ShortcutSettings";
import { TabList } from "./TabList";

export type SettingsTab = "general" | "editing" | "shortcuts";
const settingsTabs = [
   { id: "general", label: "General" },
   { id: "editing", label: "Editing" },
   { id: "shortcuts", label: "Shortcuts" },
] as const;
const themes = [
   { value: "dark", label: "Dark", icon: faMoon },
   { value: "system", label: "System", icon: faDesktop },
   { value: "light", label: "Light", icon: faSun },
] as const;
const clipNamePresets = [
   { value: "{source} ({n})", label: "Numbered" },
   { value: "{source} {start}-{end}", label: "Timestamped" },
];
const mergedNamePresets = [
   { value: "{source} (Trim)", label: "Default" },
   { value: "{source} {start}-{end}", label: "Timestamped" },
   { value: "{source} ({duration})", label: "Duration" },
];

export function SettingsPanel({
   preferences,
   onChange,
   onClose,
   mac,
   initialTab,
   onTabChange,
   source,
   clips,
}: {
   preferences: Preferences;
   onChange: (value: Preferences) => void;
   onClose: () => void;
   mac: boolean;
   initialTab: SettingsTab;
   onTabChange: (tab: SettingsTab) => void;
   source: MediaSource | null;
   clips: Clip[];
}) {
   const [tab, setTab] = useState(initialTab);
   // Reports the tab up, so reopening settings lands on the last tab used.
   const switchTab = (next: SettingsTab) => {
      setTab(next);
      onTabChange(next);
   };
   return (
      <Modal
         title="Settings"
         onClose={onClose}
         className="panel-modal"
         tabs={<TabList label="Settings sections" tabs={settingsTabs} value={tab} onChange={switchTab} />}
      >
         <div className="modal-body" key={tab}>
            {tab === "general" ? (
               <>
                  <CardGroup title="Appearance">
                     <div className="setting-row">
                        <FontAwesomeIcon className="row-icon" icon={faCircleHalfStroke} />
                        <div>
                           Theme<small>System follows your device's appearance.</small>
                        </div>
                        <SegmentedControl label="Theme" value={preferences.theme} onChange={(theme) => onChange({ ...preferences, theme })} options={themes} />
                     </div>
                     <div className="setting-row">
                        <FontAwesomeIcon className="row-icon" icon={faPalette} />
                        <div>
                           Accent colour<small>Used for buttons, active controls, and focus.</small>
                        </div>
                        <div className="accent-picker" role="group" aria-label="Accent colour">
                           {["Blue", "Purple", "Green", "Yellow", "Red"].map((name, accent) => (
                              <button
                                 key={name}
                                 aria-label={`${name} accent`}
                                 title={name}
                                 aria-pressed={preferences.accent === accent}
                                 style={{ background: `var(--clip-${accent})` }}
                                 onClick={() => onChange({ ...preferences, accent })}
                              >
                                 {preferences.accent === accent && <FontAwesomeIcon icon={faCheck} />}
                              </button>
                           ))}
                        </div>
                     </div>
                  </CardGroup>
                  <CardGroup title="Startup">
                     <Toggle
                        icon={faClockRotateLeft}
                        label="Pick up where you left off"
                        description="Reopen your latest video and timeline when AttaCut starts."
                        checked={preferences.resume}
                        onChange={(resume) => onChange({ ...preferences, resume })}
                     />
                     <Toggle
                        icon={faCloudArrowDown}
                        label="Check for updates"
                        description="Look for new AttaCut releases while the app starts. You can check anytime from the Help menu."
                        checked={preferences.updateCheck}
                        onChange={(updateCheck) => onChange({ ...preferences, updateCheck })}
                     />
                     <Toggle
                        icon={faBolt}
                        label="Autoplay opened videos"
                        description="Automatically start playback when a video loads."
                        checked={preferences.autoPlay}
                        onChange={(autoPlay) => onChange({ ...preferences, autoPlay })}
                     />
                  </CardGroup>
               </>
            ) : tab === "editing" ? (
               <>
                  <CardGroup title="Playback">
                     <Toggle
                        icon={faForward}
                        label="Play kept clips only"
                        description="Skip deleted parts when playing in the editor."
                        checked={preferences.keptOnly}
                        onChange={(keptOnly) => onChange({ ...preferences, keptOnly })}
                     />
                     <Toggle
                        icon={faPlay}
                        label="Keep playing while editing"
                        description="Don't stop playing after seeking, trimming or splitting."
                        checked={preferences.keepPlaying}
                        onChange={(keepPlaying) => onChange({ ...preferences, keepPlaying })}
                     />
                     <Toggle
                        icon={faHeadphones}
                        label="Audio scrubbing"
                        description="Play a short snippet of audio while you scrub or step through a paused video."
                        checked={preferences.audioScrub}
                        onChange={(audioScrub) => onChange({ ...preferences, audioScrub })}
                     />
                     <Toggle
                        icon={faFilm}
                        label="Frames on the timeline"
                        description="Show pictures of the video above the clips. The preview gets a little smaller."
                        checked={preferences.timelineFrames}
                        onChange={(timelineFrames) => onChange({ ...preferences, timelineFrames })}
                     />
                     <Toggle
                        icon={faArrowPointer}
                        label="Timeline skimming"
                        description="Point at the timeline to see that frame while paused. The playhead stays where it is."
                        checked={preferences.skimming}
                        onChange={(skimming) => onChange({ ...preferences, skimming })}
                     />
                  </CardGroup>
                  <CardGroup title="Export">
                     <PatternEditor
                        icon={faFilePen}
                        label="Clip naming scheme"
                        ariaLabel="Clip name pattern"
                        value={preferences.clipNamePattern}
                        onChange={(value) => onChange({ ...preferences, clipNamePattern: value })}
                        presets={clipNamePresets}
                        kind="clips"
                        source={source}
                        clips={clips}
                     />
                     <PatternEditor
                        icon={faFileVideo}
                        label="Single video naming scheme"
                        ariaLabel="Single video name pattern"
                        value={preferences.combinedNamePattern}
                        onChange={(value) => onChange({ ...preferences, combinedNamePattern: value })}
                        presets={mergedNamePresets}
                        kind="merged"
                        source={source}
                        clips={clips}
                     />
                  </CardGroup>
               </>
            ) : (
               <ShortcutSettings preferences={preferences} onChange={onChange} mac={mac} />
            )}
         </div>
      </Modal>
   );
}
