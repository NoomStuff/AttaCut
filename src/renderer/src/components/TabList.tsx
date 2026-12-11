import { useLayoutEffect, useRef } from "react";
import { navigateTabs } from "../lib/tabs";

/** Modal tabs with an underline that slides to the selected tab. */
export function TabList<T extends string>({
   label,
   tabs,
   value,
   onChange,
}: {
   label: string;
   tabs: readonly { id: T; label: string }[];
   value: T;
   onChange: (id: T) => void;
}) {
   const root = useRef<HTMLDivElement>(null);
   const placed = useRef(false);
   useLayoutEffect(() => {
      const list = root.current!;
      const place = () => {
         const selected = list.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
         if (!selected) return;
         list.style.setProperty("--tab-x", `${selected.offsetLeft}px`);
         list.style.setProperty("--tab-width", `${selected.offsetWidth}px`);
      };
      place();
      // The first placement must not slide in from the left edge.
      if (!placed.current) {
         placed.current = true;
         void list.offsetWidth;
         list.dataset["ready"] = "";
      }
      const observer = new ResizeObserver(place);
      observer.observe(list);
      return () => observer.disconnect();
   }, [value]);
   return (
      <div ref={root} className="modal-tabs" role="tablist" aria-label={label} onKeyDown={navigateTabs}>
         {tabs.map((tab) => (
            <button key={tab.id} role="tab" aria-selected={value === tab.id} tabIndex={value === tab.id ? 0 : -1} onClick={() => onChange(tab.id)}>
               {tab.label}
            </button>
         ))}
         <span className="tab-indicator" aria-hidden="true" />
      </div>
   );
}
