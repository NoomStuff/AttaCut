import { useRef, useState } from "react";
import type { ReactNode } from "react";
import { faPencil } from "@fortawesome/free-solid-svg-icons";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { WarnedField, type WarningTone } from "./FieldWarning";
import { PatternInput } from "./PatternInput";

import "./NamePattern.css";

export interface NameWarning {
   message: string;
   tone: WarningTone;
}

/** The pattern that names several files at once. Only a label until it is clicked. */
export function NamePattern({
   label,
   value,
   warning = null,
   invalid = false,
   disabled = false,
   onChange,
}: {
   label: string;
   value: string;
   warning?: NameWarning | null;
   invalid?: boolean;
   disabled?: boolean;
   /** Null hands the names back to the pattern from settings. */
   onChange: (value: string | null) => void;
}) {
   const [editing, setEditing] = useState(false);
   const before = useRef(value);
   const finish = (next?: string | null) => {
      if (next !== undefined) onChange(next);
      setEditing(false);
   };
   const warned = (field: ReactNode) => (
      <WarnedField message={warning?.message ?? null} tone={warning?.tone ?? "warning"}>
         {field}
      </WarnedField>
   );
   if (!editing)
      return warned(
         <button
            type="button"
            className="name-pattern"
            title={value}
            data-invalid={invalid || undefined}
            disabled={disabled}
            onClick={() => {
               before.current = value;
               setEditing(true);
            }}
         >
            <span>{label}</span>
            <FontAwesomeIcon icon={faPencil} />
         </button>
      );
   return (
      <span className="name-pattern-field">
         {warned(
            <PatternInput
               suggestAtOnce
               aria-label={label}
               aria-invalid={invalid}
               value={value}
               disabled={disabled}
               onChange={onChange}
               onBlur={(event) => finish(event.target.value.trim() ? undefined : null)}
               onKeyDown={(event) => {
                  if (event.key !== "Enter" && event.key !== "Escape") return;
                  event.preventDefault();
                  event.stopPropagation();
                  const dialog = event.currentTarget.closest("dialog");
                  finish(event.key === "Escape" ? before.current : value.trim() ? undefined : null);
                  // The next Enter exports.
                  dialog?.focus();
               }}
            />
         )}
      </span>
   );
}
