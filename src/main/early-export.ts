import type { ExportStage } from "../shared/types.ts";
import { statOrNull } from "./files.ts";
import { waitForWork } from "./media/shared-work.ts";

export interface ExportProgress {
   onStage?: (stage: ExportStage) => void;
   onProgress?: (fraction: number) => void;
}
type Make = (options: ExportProgress & { signal: AbortSignal }, finish: (output: string) => Promise<void>) => Promise<void>;

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
   let resolve!: (value: T) => void;
   const promise = new Promise<T>((settle) => (resolve = settle));
   return { promise, resolve };
}

/**
 * An export made while the export panel is still open. Its checked output waits in a work folder, so
 * nothing appears under its name until `publish` runs, and `cancel` deletes it.
 */
export class EarlyExport {
   private readonly controller = new AbortController();
   private readonly published = deferred<(output: string) => Promise<void>>();
   private readonly checked = deferred<boolean>();
   private readonly make: Make;
   private listener: ExportProgress = {};
   private stage: ExportStage | undefined;
   private progress = 0;
   private work: Promise<void> | null = null;
   private output: string | null = null;

   constructor(make: Make) {
      this.make = make;
   }

   get cancelled(): boolean {
      return this.controller.signal.aborted;
   }

   /** Resolves once the output is checked, or could not be made. */
   async start(): Promise<void> {
      if (this.cancelled) return;
      const { signal } = this.controller;
      this.work = this.make(
         {
            signal,
            onStage: (stage) => {
               this.stage = stage;
               this.listener.onStage?.(stage);
            },
            onProgress: (fraction) => {
               this.progress = fraction;
               this.listener.onProgress?.(fraction);
            },
         },
         async (output) => {
            this.output = output;
            this.checked.resolve(true);
            await (
               await waitForWork(this.published.promise, signal)
            )(output);
         }
      );
      // A failure here is not reported: the export then runs again the normal way and explains itself.
      this.work.catch(() => this.checked.resolve(false));
      await this.checked.promise;
   }

   /** Waits for the checked output and publishes it. False when it could not be made. */
   async publish(finish: (output: string) => Promise<void>, listener: ExportProgress, signal: AbortSignal): Promise<boolean> {
      this.listener = listener;
      if (this.stage) listener.onStage?.(this.stage);
      listener.onProgress?.(this.progress);
      const cancel = () => this.cancel();
      signal.addEventListener("abort", cancel, { once: true });
      try {
         if (!(await waitForWork(this.checked.promise, signal))) return false;
         // The output waits in the output folder, so it is gone if that was deleted in the meantime.
         if (!(await statOrNull(this.output!))) {
            this.cancel();
            await this.idle();
            return false;
         }
         this.published.resolve(finish);
         await this.work;
         return true;
      } finally {
         signal.removeEventListener("abort", cancel);
      }
   }

   cancel(): void {
      this.controller.abort();
      this.checked.resolve(false);
   }

   /** Resolves once the work folder is gone. */
   async idle(): Promise<void> {
      await this.work?.catch(() => undefined);
   }
}
