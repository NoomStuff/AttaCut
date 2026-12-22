import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { faPlus, faRotateLeft, faXmark } from "@fortawesome/free-solid-svg-icons";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import type { Preferences } from "../../../shared/types";
import { commandDefinitions, bindingsFor, displayBinding, bindingFromEvent } from "../editor/commands";
import type { CommandId } from "../editor/commands";
import { CardGroup } from "./CardGroup";
import { Button, Modal } from "./Controls";
import { DropdownSelect } from "./DropdownSelect";

const snapModifiers = [
   { value: "Alt", label: "Alt" },
   { value: "Shift", label: "Shift" },
   { value: "Control", label: "Ctrl" },
   { value: "none", label: "None" },
];
const shortcutGroups = [...new Set(Object.values(commandDefinitions).map(({ group }) => group))].map((group) => ({
   name: group,
   commands: (Object.keys(commandDefinitions) as CommandId[]).filter((id) => commandDefinitions[id].group === group),
}));

export function ShortcutSettings({ preferences, onChange, mac }: { preferences: Preferences; onChange: (value: Preferences) => void; mac: boolean }) {
   const [query, setQuery] = useState("");
   const searchRef = useRef<HTMLInputElement>(null);
   const [recording, setRecording] = useState<{ id: CommandId; index: number | null } | null>(null);
   const [conflict, setConflict] = useState("");
   const [captured, setCaptured] = useState("");
   const [confirmReset, setConfirmReset] = useState(false);
   // Runs after the modal focuses its dialog, so the search keeps focus.
   useEffect(() => searchRef.current?.focus(), []);
   const editBinding = (id: CommandId, index: number | null) => {
      setRecording({ id, index });
      setCaptured("");
      setConflict("");
   };
   const updateBindings = (id: CommandId, bindings: string[]) => {
      onChange({ ...preferences, shortcuts: { ...preferences.shortcuts, [id]: bindings } });
      setRecording(null);
      setConflict("");
   };
   const needle = query.trim().toLowerCase();
   const showHoldToSnap = ["Hold to snap", ...snapModifiers.map(({ label }) => label)].join(" ").toLowerCase().includes(needle);
   const matches = (id: CommandId) => {
      if (!needle) return true;
      if (recording?.id === id) return true;
      const bindings = bindingsFor(id, preferences.shortcuts);
      const shown = bindings.map((binding) => displayBinding(binding, mac));
      // People type key combinations with a plus as often as with a space.
      const typed = shown.map((binding) => binding.replaceAll(" ", "+"));
      return [commandDefinitions[id].label, ...bindings, ...shown, ...typed].join(" ").toLowerCase().includes(needle);
   };
   const captureBinding = (event: KeyboardEvent<HTMLButtonElement>) => {
      if (!recording || event.nativeEvent.isComposing || event.repeat) return;
      if (event.key === "Tab") return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
         setRecording(null);
         return;
      }
      if (["Control", "Meta", "Alt", "Shift"].includes(event.key)) return;
      const binding = bindingFromEvent(event.nativeEvent, mac);
      setCaptured(binding);
      if (["ALT+F4", "MOD+Q", "MOD+W", "MOD+C", "MOD+V", "MOD+X", "ENTER"].includes(binding.toUpperCase())) {
         setConflict("That shortcut belongs to the system or a standard control.");
         return;
      }
      const duplicate = (Object.keys(commandDefinitions) as CommandId[]).find((id) =>
         bindingsFor(id, preferences.shortcuts).some(
            (key, index) => !(id === recording.id && index === recording.index) && key.toUpperCase() === binding.toUpperCase()
         )
      );
      setConflict(duplicate ? `Already used by ${commandDefinitions[duplicate].label.toLowerCase()}.` : "");
   };
   return (
      <>
         <div className="shortcut-toolbar">
            <input
               ref={searchRef}
               className="shortcut-search"
               type="search"
               placeholder="Search actions or keys"
               aria-label="Search shortcuts"
               value={query}
               onChange={(event) => setQuery(event.target.value)}
            />
            <Button variant="danger-quiet" icon={faRotateLeft} onClick={() => setConfirmReset(true)}>
               Reset all
            </Button>
         </div>

         {shortcutGroups.map((group) => {
            const commands = group.commands.filter(matches);
            const showModifier = group.name === "Clips" && showHoldToSnap;
            if (!commands.length && !showModifier) return null;
            return (
               <CardGroup key={group.name} title={group.name}>
                  {showModifier && (
                     <div className="shortcut-row">
                        <div className="shortcut-line">
                           <span>Hold to snap</span>
                           <DropdownSelect
                              label="Hold to snap"
                              options={snapModifiers}
                              required
                              value={[preferences.holdToSnap]}
                              onChange={([holdToSnap]) => onChange({ ...preferences, holdToSnap: holdToSnap as Preferences["holdToSnap"] })}
                              trigger={<kbd>{snapModifiers.find(({ value }) => value === preferences.holdToSnap)!.label}</kbd>}
                           />
                        </div>
                     </div>
                  )}
                  {commands.map((id) => (
                     <div className="shortcut-row" key={id}>
                        <div className="shortcut-line">
                           <span>{commandDefinitions[id].label}</span>
                           <div className="shortcut-bindings">
                              {bindingsFor(id, preferences.shortcuts).map((binding, index) => (
                                 <span className="shortcut-chip" key={binding}>
                                    <button
                                       className="shortcut-binding"
                                       data-press-ignore
                                       aria-label={`Change ${displayBinding(binding, mac)} for ${commandDefinitions[id].label}`}
                                       onClick={() => editBinding(id, index)}
                                    >
                                       <kbd>{displayBinding(binding, mac)}</kbd>
                                    </button>
                                    <button
                                       className="shortcut-remove"
                                       aria-label={`Remove ${displayBinding(binding, mac)} from ${commandDefinitions[id].label}`}
                                       onClick={() =>
                                          updateBindings(
                                             id,
                                             bindingsFor(id, preferences.shortcuts).filter((_, i) => i !== index)
                                          )
                                       }
                                    >
                                       <FontAwesomeIcon icon={faXmark} />
                                    </button>
                                 </span>
                              ))}
                              <button
                                 className="shortcut-add"
                                 aria-label={`Add binding for ${commandDefinitions[id].label}`}
                                 onClick={() => editBinding(id, null)}
                              >
                                 <FontAwesomeIcon icon={faPlus} />
                              </button>
                           </div>
                        </div>
                        {recording?.id === id && (
                           <div className="shortcut-editor" key={`${id}-${recording.index}`}>
                              <button
                                 className="shortcut-capture"
                                 data-press-ignore
                                 ref={(element) => {
                                    element?.focus();
                                 }}
                                 aria-label={`Record binding for ${commandDefinitions[id].label}`}
                                 aria-describedby={`binding-help-${id}`}
                                 onKeyDown={captureBinding}
                              >
                                 <kbd>{captured ? displayBinding(captured, mac) : "Press keys…"}</kbd>
                              </button>
                              <div className="shortcut-editor-actions">
                                 <p id={`binding-help-${id}`} className={conflict ? "inline-error" : "shortcut-hint"} role={conflict ? "alert" : undefined}>
                                    {conflict || "Press a key combination, then save. Escape cancels."}
                                 </p>
                                 <Button onClick={() => setRecording(null)}>Cancel</Button>
                                 <Button
                                    variant="primary"
                                    disabled={!captured || !!conflict}
                                    onClick={() => {
                                       const bindings = [...bindingsFor(id, preferences.shortcuts)];
                                       if (recording.index === null) bindings.push(captured);
                                       else bindings[recording.index] = captured;
                                       updateBindings(id, bindings);
                                    }}
                                 >
                                    Save binding
                                 </Button>
                              </div>
                           </div>
                        )}
                     </div>
                  ))}
               </CardGroup>
            );
         })}
         {!showHoldToSnap && !shortcutGroups.some((group) => group.commands.some(matches)) && (
            <p className="shortcut-empty">
               No action or key matches <strong>{query.trim()}</strong>.
            </p>
         )}

         {confirmReset &&
            createPortal(
               <Modal title="Reset keyboard shortcuts?" onClose={() => setConfirmReset(false)} className="modal-small">
                  <div className="modal-body">
                     <p>This removes your custom bindings and restores the default shortcuts.</p>
                  </div>
                  <div className="modal-footer">
                     <Button onClick={() => setConfirmReset(false)}>Cancel</Button>
                     <Button
                        variant="danger"
                        icon={faRotateLeft}
                        onClick={() => {
                           onChange({ ...preferences, shortcuts: {}, holdToSnap: "Alt" });
                           setRecording(null);
                           setConflict("");
                           setQuery("");
                           setConfirmReset(false);
                        }}
                     >
                        Reset bindings
                     </Button>
                  </div>
               </Modal>,
               document.body
            )}
      </>
   );
}
