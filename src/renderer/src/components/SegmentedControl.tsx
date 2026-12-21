import type { CSSProperties } from "react";
import type { IconDefinition } from "@fortawesome/fontawesome-svg-core";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import "./SegmentedControl.css";

export function SegmentedControl<T extends string>({
   label,
   options,
   value,
   onChange,
   disabled = false,
}: {
   label: string;
   options: readonly { value: T; label: string; icon?: IconDefinition; disabled?: boolean; title?: string }[];
   value: T;
   onChange: (value: T) => void;
   disabled?: boolean;
}) {
   return (
      <div
         className="segmented-control"
         role="group"
         aria-label={label}
         aria-disabled={disabled}
         style={
            {
               "--segment-count": options.length,
               "--segment-index": Math.max(
                  0,
                  options.findIndex((option) => option.value === value)
               ),
            } as CSSProperties
         }
      >
         {options.map((option) => (
            <button
               key={option.value}
               disabled={disabled || option.disabled}
               title={option.title}
               aria-pressed={value === option.value}
               onClick={() => {
                  if (value !== option.value) onChange(option.value);
               }}
            >
               {option.icon && <FontAwesomeIcon icon={option.icon} />}
               {option.label}
            </button>
         ))}
      </div>
   );
}
