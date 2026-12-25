import { lazy, useState } from "react";
import type { ComponentType } from "react";

/**
 * A component in its own chunk that renders at once when `preload` has already run. `lazy` alone always suspends
 * the first time, and React then holds the content back for 300 ms so a loading state doesn't flicker.
 */
export function preloaded<P extends object>(load: () => Promise<ComponentType<P>>): ComponentType<P> & { preload: () => Promise<unknown> } {
   let ready: ComponentType<P> | undefined;
   const preload = () => load().then((component) => (ready = component));
   const Lazy = lazy(() => preload().then((component) => ({ default: component }))) as unknown as ComponentType<P>;
   function Preloaded(props: P) {
      // Kept for the life of the panel: switching to the loaded component halfway would mount it again.
      const [Component] = useState(() => ready ?? Lazy);
      return <Component {...props} />;
   }
   return Object.assign(Preloaded, { preload });
}
