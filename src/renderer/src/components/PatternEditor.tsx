import { useEffect, useId, useRef } from "react";
import type { IconDefinition } from "@fortawesome/fontawesome-svg-core";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import type { Clip, MediaSource } from "../../../shared/types";
import { applyNamePattern, duplicateNames, filenameError, filenameWarning, hasNameToken, nameTokens } from "../../../shared/filename";
import type { NamePatternContext } from "../../../shared/filename";
import { DropdownSelect } from "./DropdownSelect";
import { WarnedField } from "./FieldWarning";

export function PatternEditor({
   label,
   ariaLabel,
   value,
   onChange,
   presets,
   kind,
   source,
   clips,
   icon,
}: {
   label: string;
   icon: IconDefinition;
   ariaLabel: string;
   value: string;
   onChange: (value: string) => void;
   presets: { value: string; label: string }[];
   kind: "clips" | "merged";
   source: MediaSource | null;
   clips: Clip[];
}) {
   const input = useRef<HTMLInputElement>(null);
   const warningId = useId();
   // Uncontrolled on purpose, so the browser's undo stack covers typing and inserted tokens.
   useEffect(() => {
      const element = input.current;
      if (element && document.activeElement !== element && element.value !== value) element.value = value;
   }, [value]);
   const insert = (token: string) => {
      const element = input.current;
      if (!element) {
         onChange(value + token);
         return;
      }
      element.focus();
      // execCommand keeps the insert on the native undo stack, so Ctrl+Z removes it.
      const start = element.selectionStart ?? value.length;
      const end = element.selectionEnd ?? start;
      element.setSelectionRange(start, end);
      if (!document.execCommand("insertText", false, token)) {
         const next = value.slice(0, start) + token + value.slice(end);
         element.value = next;
         onChange(next);
         element.setSelectionRange(start + token.length, start + token.length);
      }
   };
   const date = new Date();
   const stem = source && hasNameToken(value) ? source.name.slice(0, -source.extension.length) : null;
   const total = source?.duration ?? 0;
   const examples: Omit<NamePatternContext, "source" | "total" | "date">[] = !clips.length
      ? kind === "clips"
         ? [0, 1, 2].map((index) => ({ index, count: 5, start: 312.4 + index * 102.5, end: 402.1 + index * 102.5 }))
         : [{ index: 0, count: 1, start: 312.4, end: 498.8 }]
      : kind === "clips"
        ? clips.map((clip, index) => ({ index, count: clips.length, start: clip.start, end: clip.end }))
        : [{ index: 0, count: 1, start: Math.min(...clips.map((clip) => clip.start)), end: Math.max(...clips.map((clip) => clip.end)) }];
   const everyName = examples.map((example) =>
      applyNamePattern(value, {
         ...example,
         ...(clips.length ? { source: stem ?? "recording", total } : { source: "my-recording", total: 634.8 }),
         date,
      })
   );
   // A long clip list would fill the example line, so an open video shows its first clip only.
   const names = clips.length ? everyName.slice(0, 1) : everyName;
   const collision = duplicateNames(everyName).size > 0;
   const overwritten = stem !== null && names.some((name) => name.toLowerCase() === stem.toLowerCase());
   // Errors block export. Warnings flag a name that works but surprises.
   const invalid = names.map((name) => filenameError(name)).find((message) => message !== null) ?? null;
   const error = invalid ?? (collision ? "This pattern gives several clips the same file name." : null);
   const warning =
      error ??
      (overwritten ? "This pattern names an output exactly like the source video." : (names.map(filenameWarning).find((message) => message !== null) ?? null));
   const preset = presets.find((entry) => entry.value === value);
   return (
      <div className="pattern-editor">
         <div className="pattern-head">
            <FontAwesomeIcon className="row-icon" icon={icon} />
            <span>{label}</span>
            <DropdownSelect
               label={`${label} preset`}
               options={presets}
               value={[preset?.value ?? ""]}
               onChange={(values) => onChange(values[0] ?? value)}
               trigger={preset?.label ?? "Custom"}
            />
         </div>
         <div className="pattern-body">
            <WarnedField message={warning} tone={error ? "danger" : "warning"} id={warningId}>
               <input
                  ref={input}
                  aria-label={ariaLabel}
                  defaultValue={value}
                  aria-invalid={error ? true : undefined}
                  aria-describedby={warning ? warningId : undefined}
                  onInput={(event) => onChange(event.currentTarget.value)}
               />
            </WarnedField>
            <div className="pattern-tokens" role="group" aria-label={`Insert into ${ariaLabel}`}>
               {nameTokens.map((entry) => (
                  <button key={entry.token} type="button" title={entry.description} onClick={() => insert(entry.token)}>
                     {entry.label}
                  </button>
               ))}
            </div>
            <small className="pattern-preview">Example: {names.join(", ")}</small>
         </div>
      </div>
   );
}
