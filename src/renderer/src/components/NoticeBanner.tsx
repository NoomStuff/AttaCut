import { useEffect, useState } from "react";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { faCircleExclamation, faCircleInfo, faTriangleExclamation, faXmark } from "@fortawesome/free-solid-svg-icons";
import { noticeLifetime } from "../lib/notices";
import type { ShownNotice } from "../lib/notices";
import { useExitValue } from "../lib/motion";
import { Button } from "./Controls";

const icons = { error: faCircleExclamation, warning: faTriangleExclamation, info: faCircleInfo };

export function NoticeBanner({ notice, onDismiss }: { notice: ShownNotice | null; onDismiss: (id: number) => void }) {
   // The held id, so a notice that goes away under the pointer cannot hold up the next one.
   const [held, setHeld] = useState<number | null>(null);
   useEffect(() => {
      const lifetime = notice && noticeLifetime(notice);
      if (!lifetime || held === notice.id) return;
      const timer = window.setTimeout(() => onDismiss(notice.id), lifetime);
      return () => window.clearTimeout(timer);
   }, [notice, held, onDismiss]);
   const presence = useExitValue(notice, 190);
   if (!presence.mounted || !presence.value) return null;
   const { id, tone, text, action } = presence.value;
   return (
      <div className={`notice-wrap${presence.closing ? " closing" : ""}`}>
         <div className={`notice ${tone}`} role={tone === "error" ? "alert" : "status"} onPointerEnter={() => setHeld(id)} onPointerLeave={() => setHeld(null)}>
            <FontAwesomeIcon icon={icons[tone]} />
            <span>{text}</span>
            {action && (
               <Button icon={action.icon} onClick={action.run}>
                  {action.label}
               </Button>
            )}
            <Button className="icon-button" icon={faXmark} aria-label="Dismiss" title="Dismiss" onClick={() => onDismiss(id)} />
         </div>
      </div>
   );
}
