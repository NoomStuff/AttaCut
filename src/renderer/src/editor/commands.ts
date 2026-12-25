import { createContext, useEffect, useRef } from "react";
import { pressRipple } from "../lib/motion";
import { keyboardMode, markShortcut } from "../lib/keyboardMode";
export const commandDefinitions = {
   open: { label: "Open file…", bindings: ["Mod+O"], group: "File" },
   previousFile: { label: "Previous video in folder", bindings: ["PageUp"], group: "File" },
   nextFile: { label: "Next video in folder", bindings: ["PageDown"], group: "File" },
   saveProject: { label: "Save project", bindings: ["Mod+S"], group: "File" },
   saveProjectAs: { label: "Save project as…", bindings: ["Mod+Shift+S"], group: "File" },
   export: { label: "Export…", bindings: ["Mod+E"], group: "File" },
   frame: { label: "Export frame…", bindings: ["Mod+Shift+E"], group: "File" },
   copyFrame: { label: "Copy frame", bindings: ["Mod+Shift+C"], group: "File" },
   reveal: { label: "Show in folder", bindings: [], group: "File" },
   closeProject: { label: "Close project", bindings: [], group: "File" },
   quit: { label: "Quit AttaCut", bindings: [], group: "File" },
   play: { label: "Play / pause", bindings: ["Space"], group: "Playback" },
   frameBack: { label: "Previous frame", bindings: [","], group: "Playback", repeat: true },
   frameForward: { label: "Next frame", bindings: ["."], group: "Playback", repeat: true },
   speedDown: { label: "Slower playback", bindings: ["["], group: "Playback", repeat: true },
   speedUp: { label: "Faster playback", bindings: ["]"], group: "Playback", repeat: true },
   speedReset: { label: "Normal playback speed", bindings: ["\\"], group: "Playback" },
   mute: { label: "Toggle mute playback", bindings: ["M"], group: "Playback" },
   volumeUp: { label: "Volume up", bindings: ["ArrowUp"], group: "Playback", repeat: true },
   volumeDown: { label: "Volume down", bindings: ["ArrowDown"], group: "Playback", repeat: true },
   snap: { label: "Snap to keyframes", bindings: ["C"], group: "Clips" },
   merge: { label: "Merge at playhead", bindings: ["E"], group: "Clips" },
   toggleClip: { label: "Toggle clip at playhead", bindings: ["W"], group: "Clips" },
   preview: { label: "Preview highlighted clip", bindings: ["P"], group: "Playback" },
   back: { label: "Back one second", bindings: ["ArrowLeft"], group: "Playback", repeat: true },
   forward: { label: "Forward one second", bindings: ["ArrowRight"], group: "Playback", repeat: true },
   backFast: { label: "Back five seconds", bindings: ["Shift+ArrowLeft"], group: "Playback", repeat: true },
   forwardFast: { label: "Forward five seconds", bindings: ["Shift+ArrowRight"], group: "Playback", repeat: true },
   previousKeyframe: { label: "Previous keyframe", bindings: ["Shift+,", "Alt+ArrowLeft"], group: "Playback", repeat: true },
   nextKeyframe: { label: "Next keyframe", bindings: ["Shift+.", "Alt+ArrowRight"], group: "Playback", repeat: true },
   previous: { label: "Previous cut", bindings: ["Mod+ArrowLeft"], group: "Clips" },
   next: { label: "Next cut", bindings: ["Mod+ArrowRight"], group: "Clips" },
   split: { label: "Split at playhead", bindings: ["S"], group: "Clips" },
   autoDetectCuts: { label: "Auto detect cuts…", bindings: [], group: "Clips" },
   cutEndCard: { label: "Cut off end card", bindings: [], group: "Clips" },
   copyChapters: { label: "Copy clip times as YouTube chapters", bindings: [], group: "Clips" },
   copyCsv: { label: "Copy clip times as CSV", bindings: [], group: "Clips" },
   setStart: { label: "Trim left", bindings: ["A"], group: "Clips" },
   setEnd: { label: "Trim right", bindings: ["D"], group: "Clips" },
   extendPrevious: { label: "Extend previous clip to playhead", bindings: [], group: "Clips" },
   extendNext: { label: "Extend next clip to playhead", bindings: [], group: "Clips" },
   delete: { label: "Delete highlighted clip", bindings: ["Delete"], group: "Clips" },
   add: { label: "Add clip in gap", bindings: [], group: "Clips" },
   invert: { label: "Invert clips", bindings: [], group: "Clips" },
   undo: { label: "Undo", bindings: ["Mod+Z"], group: "Edit" },
   redo: { label: "Redo", bindings: ["Mod+Shift+Z", "Mod+Y"], group: "Edit" },
   fit: { label: "Fit timeline", bindings: ["F", "0"], group: "View" },
   zoomIn: { label: "Zoom in", bindings: ["="], group: "View" },
   zoomOut: { label: "Zoom out", bindings: ["-"], group: "View" },
   focusClip: { label: "Focus highlighted clip", bindings: ["V"], group: "View" },
   fullscreen: { label: "Fullscreen video", bindings: ["F11"], group: "View" },
   options: { label: "Settings…", bindings: ["Mod+,"], group: "View" },
   settings: { label: "Settings…", bindings: [], group: "View" },
   palette: { label: "Command palette", bindings: ["Mod+K", "Mod+Shift+P"], group: "View" },
   help: { label: "Help", bindings: ["F1"], group: "Help" },
   shortcuts: { label: "Keyboard shortcuts", bindings: ["/"], group: "Help" },
   releases: { label: "Releases page", bindings: [], group: "Help" },
   reportBug: { label: "Report a bug…", bindings: [], group: "Help" },
   exportLogs: { label: "Export logs…", bindings: [], group: "Help" },
   updates: { label: "Check for updates", bindings: [], group: "Help" },
   about: { label: "About", bindings: [], group: "Help" },
   reset: { label: "Factory reset", bindings: [], group: "Help" },
} as const;
export type CommandId = keyof typeof commandDefinitions;
export interface Command {
   resolve?: () => (() => void) | undefined;
   /** A label that depends on the current document, for in-app menus. */
   label?: () => string;
   feedback?: () => CommandId;
   /** Whether a toggle is on, for commands that switch a setting. */
   checked?: () => boolean;
   enabled: () => boolean;
   run: () => void;
   /** Replaces `run` for a held key. Returns what to do once the key lifts, or once the window loses focus. */
   press?: () => () => void;
}
/** Availability and execution resolve the same current action, including after another edit. */
export function resolvedCommand(resolve: () => (() => void) | undefined): Command {
   return { resolve, enabled: () => !!resolve(), run: () => resolve()?.() };
}
export type Commands = Record<CommandId, Command>;
/** Buttons, native menus and shortcuts all recheck availability before executing. */
export function guardCommands(commands: Commands): Commands {
   return Object.fromEntries(
      Object.entries(commands).map(([id, command]) => [
         id,
         command.resolve
            ? command
            : {
                 ...command,
                 ...resolvedCommand(() => (command.enabled() ? command.run : undefined)),
              },
      ])
   ) as Commands;
}
export const CommandContext = createContext<{
   commands: Commands;
   overrides: Record<string, string[]>;
   mac: boolean;
   /** Commands are briefly blocked during a trim or a step to the next video. Buttons keep the look they had, so the toolbar does not blink. */
   held?: boolean;
   holdToSnap?: "Alt" | "Shift" | "Control" | "none";
} | null>(null);
export function isCommandId(id: string): id is CommandId {
   return Object.hasOwn(commandDefinitions, id);
}
export function bindingsFor(id: CommandId, overrides: Record<string, string[]>): readonly string[] {
   return overrides[id] ?? commandDefinitions[id].bindings;
}
export function commandForBinding(binding: string, overrides: Record<string, string[]>, temporaryModifier: boolean | string = false): CommandId | undefined {
   const exact = (Object.keys(commandDefinitions) as CommandId[]).find((id) =>
      bindingsFor(id, overrides).some((key) => key.toUpperCase() === binding.toUpperCase())
   );
   if (exact || !temporaryModifier) return exact;
   // Explicit combinations win; otherwise the held snapping modifier leaves other shortcuts usable.
   const modifier = (temporaryModifier === true ? "Alt" : temporaryModifier).toUpperCase();
   if (modifier === "MOD" && /^MOD\+[ACVWXQ]$/i.test(binding)) return undefined;
   const parts = binding.split("+");
   return parts.some((part) => part.toUpperCase() === modifier)
      ? commandForBinding(parts.filter((part) => part.toUpperCase() !== modifier).join("+"), overrides)
      : undefined;
}
export function displayBindings(bindings: readonly string[], mac: boolean): string {
   return bindings.map((binding) => displayBinding(binding, mac)).join(" / ");
}
/** Keys are separated by spaces, as in "Ctrl Shift S". A plus sign that is itself the key stays. */
export function displayBinding(binding: string, mac: boolean): string {
   return binding
      .replace(/\+(?=.)/g, " ")
      .replace("Mod", mac ? "⌘" : "Ctrl")
      .replaceAll("ArrowLeft", "←")
      .replaceAll("ArrowRight", "→")
      .replaceAll("ArrowUp", "↑")
      .replaceAll("ArrowDown", "↓")
      .replace("PageUp", "PgUp")
      .replace("PageDown", "PgDn");
}
export function bindingFromEvent(event: KeyboardEvent, mac: boolean): string {
   // Shift turns , and . into < and > on many layouts, so read them back as the frame keys.
   const key = event.shiftKey && event.code === "Comma" ? "," : event.shiftKey && event.code === "Period" ? "." : event.key;
   const parts: string[] = [];
   if (mac ? event.metaKey : event.ctrlKey) parts.push("Mod");
   if (mac ? event.ctrlKey : event.metaKey) parts.push(mac ? "Ctrl" : "Meta");
   if (event.altKey) parts.push("Alt");
   if (event.shiftKey && (key.length > 1 || /[a-z]/i.test(key) || key === "," || key === ".")) parts.push("Shift");
   parts.push(key === " " ? "Space" : key.length === 1 ? key.toUpperCase() : key);
   return parts.join("+");
}
function flashPress(button: HTMLElement) {
   if (!(button instanceof HTMLButtonElement) || button.disabled || button.getAttribute("aria-disabled") === "true") return;
   const rect = button.getBoundingClientRect();
   pressRipple(button, rect.width / 2, rect.height / 2);
   button.classList.add("releasing");
}
/** Pulses the buttons for a command run without clicking them, so a shortcut or the palette shows what it pressed. */
export function flashCommand(commands: Commands, id: CommandId): void {
   const feedbackId = commands[id].feedback?.() ?? id;
   document.querySelectorAll<HTMLElement>(`[data-command="${feedbackId}"]`).forEach((button) => {
      button.classList.remove("shortcut-active");
      void button.offsetWidth;
      button.classList.add("shortcut-active");
      flashPress(button);
      window.setTimeout(() => button.classList.remove("shortcut-active"), 480);
   });
}
export function useCommands(
   commands: Commands,
   overrides: Record<string, string[]>,
   mac: boolean,
   blocked: boolean,
   temporaryModifier: string | false = "Alt"
): void {
   const latest = useRef({ commands, overrides, mac, blocked, temporaryModifier });
   latest.current = { commands, overrides, mac, blocked, temporaryModifier };
   useEffect(() => {
      let held: { code: string; release: () => void } | null = null;
      const letGo = () => {
         held?.release();
         held = null;
      };
      const keyup = (event: KeyboardEvent) => {
         if (event.code === held?.code) letGo();
      };
      const execute = (id: string, resolved?: () => void) => {
         // A dialog's open attribute clears as soon as it dismisses, while its exit fade still renders.
         if (!isCommandId(id) || latest.current.blocked || document.querySelector('dialog[open], [data-editor-shortcuts="blocked"]')) return;
         const command = latest.current.commands[id];
         const action = resolved ?? (command.resolve ? command.resolve() : command.enabled() ? command.run : undefined);
         if (action) {
            // Read before running, since the action can change which button stands for it.
            flashCommand(latest.current.commands, id);
            action();
         }
      };
      const handler = (event: KeyboardEvent) => {
         const target = event.target;
         if (
            latest.current.blocked ||
            document.querySelector('dialog[open], [data-editor-shortcuts="blocked"]') ||
            event.isComposing ||
            (target instanceof HTMLElement && target.closest("input, textarea, select, [contenteditable=true]"))
         )
            return;
         if (
            target instanceof HTMLElement &&
            target.closest("[role=slider]") &&
            ["ArrowLeft", "ArrowRight"].includes(event.key) &&
            !event.altKey &&
            !event.ctrlKey &&
            !event.metaKey
         )
            return;
         // A keyboard-focused control keeps the keys it answers itself: Enter and Space on a button,
         // and navigation keys in menus, lists and tabs. A button focused by click gives them up,
         // so Space still plays after a click.
         if (
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            target instanceof HTMLElement &&
            ((keyboardMode() && target.closest('button, a[href], [role="button"]') && (event.key === "Enter" || event.key === " ")) ||
               target.closest('[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"], [role="radio"], [role="tab"]'))
         )
            return;
         const binding = bindingFromEvent(event, latest.current.mac);
         const id = commandForBinding(binding, latest.current.overrides, latest.current.temporaryModifier);
         if (!id) return;
         const command = latest.current.commands[id];
         const action = command.resolve ? command.resolve() : command.enabled() ? command.run : undefined;
         if (!action) return;
         event.preventDefault();
         markShortcut(event);
         // Blur a mouse-focused button so the shortcut does not leave it as a keyboard target.
         if (!keyboardMode() && target instanceof HTMLElement && target.closest("button")) target.blur();
         const definition = commandDefinitions[id];
         if (event.repeat && !("repeat" in definition && definition.repeat)) return;
         const { press } = command;
         if (press)
            execute(id, () => {
               letGo();
               held = { code: event.code, release: press() };
            });
         else execute(id, action);
      };
      window.addEventListener("keydown", handler);
      window.addEventListener("keyup", keyup);
      window.addEventListener("blur", letGo);
      const unsubscribe = window.desktop.onCommand(execute);
      return () => {
         letGo();
         window.removeEventListener("keydown", handler);
         window.removeEventListener("keyup", keyup);
         window.removeEventListener("blur", letGo);
         unsubscribe();
      };
   }, []);
}
