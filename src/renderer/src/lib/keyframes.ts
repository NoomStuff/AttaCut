import { useEffect, useState } from "react";
import type { MediaSource } from "../../../shared/types";
import { afterIdle } from "./prefetch";
import { errorText } from "./errors";
import { sourceFrames } from "./frames";

export interface KeyframeOptions {
   source: MediaSource | null;
   snapping: boolean;
   loading: boolean;
   /** Optional prefetch failures are only reported when snapping was requested. */
   onError: (message: string) => void;
}

/** Keyframes of the active source for snapping, from the shared frame index. Without a snapping request the read waits for an idle slot. */
export function useKeyframes({ source, snapping, loading, onError }: KeyframeOptions): { keyframes: number[]; reading: boolean } {
   const [loaded, setLoaded] = useState<{ id: string; keys: number[] } | null>(null);
   const [reading, setReading] = useState(false);
   const ready = !!source && loaded?.id === source.id;
   useEffect(() => {
      if (!source || loading || ready) return;
      let cancelled = false;
      const read = () => {
         setReading(snapping);
         sourceFrames(source)
            .then(({ keys }) => {
               if (!cancelled) setLoaded({ id: source.id, keys: Array.from(keys) });
            })
            .catch((value: unknown) => {
               if (!cancelled && snapping) onError(errorText(value));
            })
            .finally(() => {
               if (!cancelled) setReading(false);
            });
      };
      const cancelIdle = snapping ? (read(), () => {}) : afterIdle(read);
      return () => {
         cancelled = true;
         cancelIdle();
      };
   }, [source, snapping, loading, ready, onError]);
   return { keyframes: ready ? loaded.keys : empty, reading };
}
const empty: number[] = [];
