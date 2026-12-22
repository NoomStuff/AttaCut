/** A caller may stop waiting without cancelling work other callers still need. */
export function waitForWork<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
   if (!signal) return work;
   if (signal.aborted) return Promise.reject(signal.reason);
   return new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
   });
}

export interface SharedTask<T> {
   join: (signal: AbortSignal) => Promise<T>;
   readonly failed: boolean;
}
/** Work several callers can wait on, kept after it succeeds. It stops shortly after the last caller leaves. */
export function sharedTask<T>(run: (signal: AbortSignal) => Promise<T>): SharedTask<T> {
   const controller = new AbortController();
   const work = run(controller.signal);
   let state: "running" | "done" | "failed" = "running";
   let waiting = 0;
   work.then(
      () => (state = "done"),
      () => (state = "failed")
   );
   return {
      get failed() {
         return state === "failed" || controller.signal.aborted;
      },
      async join(signal) {
         waiting++;
         try {
            return await waitForWork(work, signal);
         } finally {
            // A changed setting leaves and joins again right away, and should find the work still running.
            if (--waiting === 0 && state === "running") setTimeout(() => waiting || state !== "running" || controller.abort(), 250).unref();
         }
      },
   };
}
