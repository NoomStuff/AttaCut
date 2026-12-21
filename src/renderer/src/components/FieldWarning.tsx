import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { faCircleExclamation, faTriangleExclamation } from "@fortawesome/free-solid-svg-icons";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";

export type WarningTone = "warning" | "danger";

/** Wraps a text field and marks a problem with its value at the field's end. */
export function WarnedField({ message, tone, id, children }: { message: string | null; tone: WarningTone; id?: string; children: ReactNode }) {
   // An untouched field must not play the exit animation when it first renders.
   const [appeared, setAppeared] = useState(!!message);
   useEffect(() => {
      if (message) setAppeared(true);
   }, [message]);
   return (
      <span className="warned-field">
         {children}
         <span
            className="field-warning"
            data-state={message ? "visible" : appeared ? "leaving" : "hidden"}
            data-tone={tone}
            role="img"
            aria-label={message ?? undefined}
            aria-hidden={!message}
            tabIndex={message ? 0 : -1}
         >
            <FontAwesomeIcon icon={tone === "danger" ? faTriangleExclamation : faCircleExclamation} />
            {message && (
               <span className="bubble field-warning-tooltip" role="tooltip" id={id}>
                  {message}
               </span>
            )}
         </span>
      </span>
   );
}
