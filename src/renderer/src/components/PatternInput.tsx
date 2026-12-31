import { useEffect, useId, useImperativeHandle, useRef, useState } from "react";
import type { ComponentProps, Ref } from "react";
import { nameTokens } from "../../../shared/filename";
import { patternSuggestions } from "../lib/patternSuggestions";
import type { PatternSuggestions } from "../lib/patternSuggestions";
import { useExitValue } from "../lib/motion";

import "./PatternInput.css";

export interface PatternInputHandle {
   insert: (token: string) => void;
}

interface OpenList extends PatternSuggestions {
   /** -1 while nothing is picked, so Enter keeps its own meaning. */
   active: number;
}

/** A name pattern that suggests its tokens after a `{` or a press of the down arrow. */
export function PatternInput({
   ref,
   value,
   onChange,
   suggestAtOnce = false,
   onBlur,
   onKeyDown,
   ...props
}: Omit<ComponentProps<"input">, "ref" | "value" | "defaultValue" | "onChange"> & {
   ref?: Ref<PatternInputHandle>;
   value: string;
   onChange: (value: string) => void;
   /** Takes the focus with every token listed, for a field that opens on request. */
   suggestAtOnce?: boolean;
}) {
   const input = useRef<HTMLInputElement>(null);
   const listId = useId();
   const every = (at: number, active: number): OpenList => ({ tokens: nameTokens, from: at, to: at, active });
   const [list, setList] = useState<OpenList | null>(() => (suggestAtOnce ? every(value.length, -1) : null));
   const presence = useExitValue(list, 110);
   const shown = list ?? presence.value;
   // Uncontrolled on purpose, so the browser's undo stack covers typing and inserted tokens.
   useEffect(() => {
      const element = input.current;
      if (element && document.activeElement !== element && element.value !== value) element.value = value;
   }, [value]);
   useEffect(() => {
      if (!suggestAtOnce) return;
      const element = input.current!;
      element.focus();
      element.setSelectionRange(element.value.length, element.value.length);
   }, [suggestAtOnce]);
   const suggest = () => {
      const element = input.current!;
      const found = element.selectionStart === element.selectionEnd ? patternSuggestions(element.value, element.selectionStart ?? 0) : null;
      setList(found && { ...found, active: 0 });
   };
   const insert = (token: string, range?: PatternSuggestions) => {
      const element = input.current!;
      element.focus();
      const from = range?.from ?? element.selectionStart ?? element.value.length;
      const to = range?.to ?? element.selectionEnd ?? from;
      element.setSelectionRange(from, to);
      // execCommand keeps the insert on the native undo stack, so Ctrl+Z removes it.
      if (!document.execCommand("insertText", false, token)) {
         element.setRangeText(token, from, to, "end");
         onChange(element.value);
      }
      setList(null);
   };
   useImperativeHandle(ref, () => ({ insert }));
   return (
      <span className="pattern-input">
         <input
            {...props}
            ref={input}
            role="combobox"
            autoComplete="off"
            aria-autocomplete="list"
            aria-expanded={!!list}
            aria-controls={list ? listId : undefined}
            aria-activedescendant={list && list.active >= 0 ? `${listId}-${list.active}` : undefined}
            defaultValue={value}
            onInput={(event) => {
               onChange(event.currentTarget.value);
               suggest();
            }}
            onSelect={(event) => {
               // Moving the caret away closes the list. It never opens one.
               const element = event.currentTarget;
               if (list && (element.selectionStart !== element.selectionEnd || element.selectionStart! < list.from || element.selectionStart! > list.to))
                  setList(null);
            }}
            onBlur={(event) => {
               setList(null);
               onBlur?.(event);
            }}
            onKeyDown={(event) => {
               const { key } = event;
               const move = key === "ArrowDown" ? 1 : key === "ArrowUp" ? -1 : 0;
               const picked = list?.tokens[list.active];
               if (move) {
                  if (list) {
                     const count = list.tokens.length;
                     setList({ ...list, active: list.active < 0 ? (move > 0 ? 0 : count - 1) : (list.active + move + count) % count });
                  } else if (move > 0) setList(every(event.currentTarget.selectionStart ?? value.length, 0));
               } else if (list && picked && (key === "Enter" || key === "Tab")) insert(picked.token, list);
               else if (list && picked && key === "Escape") setList(null);
               else {
                  onKeyDown?.(event);
                  return;
               }
               event.preventDefault();
               event.stopPropagation();
            }}
         />
         {shown && (
            <span
               ref={(element) => {
                  // The top layer keeps the list whole where a dialog would cut it off.
                  if (element && !element.matches(":popover-open")) element.showPopover();
               }}
               popover="manual"
               className={`select-menu pattern-suggestions${list ? "" : " closing"}`}
               id={listId}
               role="listbox"
               aria-label="Name parts"
               onPointerDown={(event) => event.preventDefault()}
            >
               {shown.tokens.map(({ token, label, description }, index) => (
                  <button
                     key={token}
                     id={`${listId}-${index}`}
                     type="button"
                     role="option"
                     tabIndex={-1}
                     aria-selected={index === shown.active}
                     title={description}
                     data-press-ignore
                     onClick={() => insert(token, shown)}
                  >
                     <span>{label}</span>
                     <small>{token}</small>
                  </button>
               ))}
            </span>
         )}
      </span>
   );
}
