import { useId } from "react";
import type { ReactNode } from "react";

/** A titled card whose children become divided rows. */
export function CardGroup({ title, children }: { title: string; children: ReactNode }) {
   const id = useId();
   return (
      <section className="card-group" aria-labelledby={id}>
         <h3 id={id}>{title}</h3>
         <div className="card">{children}</div>
      </section>
   );
}
