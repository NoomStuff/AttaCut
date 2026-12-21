import { useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import type { IconDefinition } from "@fortawesome/fontawesome-svg-core";
import { faFileLines, faFilm, faMagnifyingGlass } from "@fortawesome/free-solid-svg-icons";
import type { RecentEntry } from "../../../shared/recent";
import { CommandContext, bindingFromEvent, bindingsFor, commandDefinitions, commandForBinding, flashCommand, isCommandId } from "../editor/commands";
import type { CommandId } from "../editor/commands";
import { searchPalette } from "../editor/paletteSearch";
import type { PaletteEntry, PaletteMatch } from "../editor/paletteSearch";
import { BindingKeys } from "./Controls";
import { menuIcons } from "./commandIcons";

interface PaletteItem extends PaletteEntry {
   key: string;
   icon: IconDefinition | undefined;
   bindings: readonly string[];
   /** On or off for a toggle, undefined for a plain action. */
   checked?: boolean | undefined;
   /** Listed only once something is typed. */
   searchOnly?: boolean;
   run: () => void;
}

const keywords: Partial<Record<CommandId, string>> = {
   open: "import load video",
   export: "save render clips",
   frame: "screenshot snapshot image still picture",
   play: "pause resume",
   mute: "sound audio unmute",
   volumeUp: "louder sound audio",
   volumeDown: "quieter sound audio",
   speedUp: "fast",
   speedDown: "slow",
   split: "cut",
   setStart: "start begin in point",
   setEnd: "end out point",
   delete: "remove",
   toggleClip: "keep remove",
   snap: "magnet lossless keyframes",
   autoDetectCuts: "scenes",
   invert: "flip swap",
   fullscreen: "maximize",
   options: "preferences",
   shortcuts: "keys bindings hotkeys",
   copyChapters: "timestamps",
   reset: "defaults",
};

/** Commands run most recently come first in an empty palette, for this session. */
let recentKeys: string[] = [];
const recentLimit = 4;
const recentTitle = "Recently used";
/** Keys that move the selection, and how far. Paging stops at the ends instead of wrapping. */
const steps: Record<string, number> = { ArrowDown: 1, ArrowUp: -1, PageDown: 8, PageUp: -8 };

export function CommandPalette({ recent, onClose }: { recent: { files: RecentEntry[]; open: (path: string) => void }; onClose: () => void }) {
   const context = useContext(CommandContext)!;
   // A snapshot of what is available when the palette opens. Running a command still rechecks it.
   const [items] = useState(() => {
      const seen = new Set<string>();
      const commands: PaletteItem[] = [];
      for (const id of Object.keys(commandDefinitions) as CommandId[]) {
         const command = context.commands[id];
         const label = command.label?.() ?? commandDefinitions[id].label;
         if (id === "palette" || seen.has(label) || !command.enabled()) continue;
         seen.add(label);
         commands.push({
            key: id,
            label,
            detail: commandDefinitions[id].group,
            keywords: keywords[id] ?? "",
            icon: menuIcons[id],
            bindings: bindingsFor(id, context.overrides),
            checked: command.checked?.(),
            run: command.run,
         });
      }
      const rank = (item: PaletteItem) => (recentKeys.includes(item.key) ? recentKeys.indexOf(item.key) : recentLimit);
      const files: PaletteItem[] = recent.files
         .filter((file) => !file.missing)
         .map((file) => ({
            key: `recent:${file.path}`,
            label: file.name,
            detail: "Recent file",
            keywords: `open ${file.directory}`,
            icon: file.kind === "project" ? faFileLines : faFilm,
            bindings: [],
            searchOnly: true,
            run: () => recent.open(file.path),
         }));
      return [...commands.toSorted((a, b) => rank(a) - rank(b)), ...files];
   });
   const [query, setQuery] = useState("");
   const [active, setActive] = useState(0);
   // An empty query lists commands in titled sections. A search lists matches by score.
   const sections = useMemo(() => {
      if (query.trim()) return [{ title: null, matches: searchPalette(items, query) }];
      const grouped = new Map<string, PaletteMatch<PaletteItem>[]>();
      for (const entry of items) {
         if (entry.searchOnly) continue;
         const title = recentKeys.includes(entry.key) ? recentTitle : entry.detail;
         grouped.set(title, [...(grouped.get(title) ?? []), { entry, highlight: [] }]);
      }
      return [...grouped].map(([title, matches]) => ({ title, matches }));
   }, [items, query]);
   const results = useMemo(() => sections.flatMap((section) => section.matches), [sections]);
   const dialog = useRef<HTMLDialogElement>(null);
   const input = useRef<HTMLInputElement>(null);
   const list = useRef<HTMLDivElement>(null);
   const closing = useRef(false);
   const timer = useRef(0);
   const listId = useId();
   const optionId = (index: number) => `${listId}-${index}`;
   useEffect(() => {
      const element = dialog.current!;
      element.showModal();
      input.current!.focus();
      return () => {
         window.clearTimeout(timer.current);
         element.close();
      };
   }, []);
   useLayoutEffect(() => {
      // The first option scrolls to the very top, so its section title shows too.
      if (active === 0) list.current?.scrollTo({ top: 0 });
      else document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: "nearest" });
   }, [active, results, listId]);
   // The dialog closes natively at once, so focus and clicks return to the app during the fade.
   const close = (then?: () => void) => {
      if (closing.current) return;
      closing.current = true;
      dialog.current?.close();
      then?.();
      timer.current = window.setTimeout(onClose, 140);
   };
   const choose = (item: PaletteItem | undefined) => {
      if (!item) return;
      recentKeys = [item.key, ...recentKeys.filter((key) => key !== item.key)].slice(0, recentLimit);
      close(() => {
         if (isCommandId(item.key)) flashCommand(context.commands, item.key);
         item.run();
      });
   };
   const move = (step: number) =>
      setActive((current) => {
         if (!results.length) return 0;
         if (Math.abs(step) === 1) return (current + step + results.length) % results.length;
         return Math.max(0, Math.min(results.length - 1, current + step));
      });
   const outside = (event: ReactMouseEvent<HTMLDialogElement>) => {
      const rect = event.currentTarget.getBoundingClientRect();
      return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
   };
   let index = -1;
   return (
      <dialog
         ref={dialog}
         className="modal command-palette"
         aria-label="Command palette"
         onCancel={(event) => {
            event.preventDefault();
            // Escape clears a search first, then closes.
            if (query) {
               setQuery("");
               setActive(0);
            } else close();
         }}
         onPointerDown={(event) => {
            if (event.target === event.currentTarget && outside(event)) close();
         }}
      >
         <label className="palette-field">
            <FontAwesomeIcon icon={faMagnifyingGlass} aria-hidden="true" />
            <input
               ref={input}
               type="text"
               role="combobox"
               aria-label="Search commands"
               aria-expanded="true"
               aria-controls={listId}
               aria-activedescendant={results[active] ? optionId(active) : undefined}
               aria-autocomplete="list"
               placeholder="Search commands and recent files"
               spellCheck={false}
               value={query}
               onChange={(event) => {
                  setQuery(event.target.value);
                  setActive(0);
               }}
               onKeyDown={(event) => {
                  const step = event.key === "Tab" ? (event.shiftKey ? -1 : 1) : steps[event.key];
                  if (step) {
                     event.preventDefault();
                     move(step);
                  } else if (event.key === "Enter") {
                     event.preventDefault();
                     choose(results[active]?.entry);
                  } else if (commandForBinding(bindingFromEvent(event.nativeEvent, context.mac), context.overrides) === "palette") {
                     event.preventDefault();
                     close();
                  }
               }}
            />
         </label>
         {results.length ? (
            <div ref={list} id={listId} className="palette-list" role="listbox" aria-label="Commands">
               {sections.map(({ title, matches }) => (
                  <div key={title ?? "results"} role="group" aria-label={title ?? undefined}>
                     {title && (
                        <div className="palette-heading" aria-hidden="true">
                           {title}
                        </div>
                     )}
                     {matches.map(({ entry, highlight }) => {
                        const position = ++index;
                        return (
                           <div
                              key={entry.key}
                              id={optionId(position)}
                              className="palette-option"
                              role="option"
                              aria-selected={position === active}
                              aria-checked={entry.checked}
                              // Pointer moves, not enters, so a list scrolling under a still pointer keeps the keyboard's choice.
                              onPointerMove={() => setActive(position)}
                              onClick={() => choose(entry)}
                           >
                              <span className="menu-icon" aria-hidden="true">
                                 {entry.icon && <FontAwesomeIcon icon={entry.icon} />}
                              </span>
                              <span className="palette-label">
                                 <Highlighted text={entry.label} at={highlight} />
                              </span>
                              {entry.checked !== undefined && (
                                 <span className={`palette-state${entry.checked ? " on" : ""}`}>{entry.checked ? "On" : "Off"}</span>
                              )}
                              {entry.searchOnly && <span className="palette-detail">{entry.detail}</span>}
                              <BindingKeys bindings={entry.bindings} mac={context.mac} />
                           </div>
                        );
                     })}
                  </div>
               ))}
            </div>
         ) : (
            <p className="palette-empty">
               Nothing matches <strong>{query.trim()}</strong>
            </p>
         )}
         <div className="palette-footer" aria-hidden="true">
            <span>
               <kbd className="keycap">↑</kbd>
               <kbd className="keycap">↓</kbd> Select
            </span>
            <span>
               <kbd className="keycap">↵</kbd> Run
            </span>
            <span>
               <kbd className="keycap">Esc</kbd> {query ? "Clear" : "Close"}
            </span>
         </div>
      </dialog>
   );
}

function Highlighted({ text, at }: { text: string; at: number[] }) {
   if (!at.length) return text;
   const marked = new Set(at);
   const parts: { text: string; marked: boolean }[] = [];
   for (let index = 0; index < text.length; index++) {
      const last = parts.at(-1);
      if (last && last.marked === marked.has(index)) last.text += text[index];
      else parts.push({ text: text[index]!, marked: marked.has(index) });
   }
   return parts.map((part, index) => (part.marked ? <mark key={index}>{part.text}</mark> : part.text));
}
