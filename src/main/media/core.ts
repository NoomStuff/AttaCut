import { spawn } from "node:child_process";
import type { ChildProcessByStdio } from "node:child_process";
import type { Writable } from "node:stream";
import type { Socket } from "node:net";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { setPriority } from "node:os";
import { recordDiagnostic } from "../diagnostics.ts";
import { appFailure } from "../failure.ts";

const Kind = { Request: 1, Cancel: 2, Credit: 3 } as const;
type Kind = (typeof Kind)[keyof typeof Kind];
const Reply = { Result: 1, Error: 2, Chunk: 3, Progress: 4 } as const;
type Reply = (typeof Reply)[keyof typeof Reply];

export class MediaError extends Error {
   readonly cancelled: boolean;
   constructor(message: string, cancelled = false) {
      super(message);
      this.name = cancelled ? "AbortError" : "MediaError";
      this.cancelled = cancelled;
   }
}

export interface Chunk {
   meta: Record<string, unknown>;
   data: Buffer;
}

export interface CallOptions {
   signal?: AbortSignal | undefined;
   onChunk?: ((chunk: Chunk) => void) | undefined;
   onProgress?: ((fraction: number, stage?: string) => void) | undefined;
   /** Streams pause after this many unconsumed bytes; `grant` releases more. */
   credit?: number;
}

interface Pending {
   resolve: (value: unknown) => void;
   reject: (error: Error) => void;
   options: CallOptions;
}

export function corePath(): string {
   const name = `attacut-media${process.platform === "win32" ? ".exe" : ""}`;
   const configured = process.env["ATTACUT_MEDIA_PATH"];
   if (configured) return configured;
   const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
   const bundled = resources ? join(resources, "media", name) : "";
   if (bundled && existsSync(bundled)) return bundled;
   return resolve("native/build", name);
}

/**
 * One attacut-media process. Each call is a request that runs on its own native thread;
 * streaming calls receive chunks and stay paused until their consumer grants more credit.
 */
export class MediaCore {
   private child: ChildProcessByStdio<Writable, Socket, Socket> | null = null;
   private nextId = 1;
   private readonly pending = new Map<number, Pending>();
   /** Unparsed output; joined only once a whole frame has arrived, so large frames are copied once. */
   private parts: Buffer[] = [];
   private buffered = 0;
   private stderr = "";
   private readonly lowPriority: boolean;

   constructor(options: { lowPriority?: boolean } = {}) {
      this.lowPriority = !!options.lowPriority;
   }

   /** Starts the engine ahead of its first call, so opening a file never waits for process startup. */
   warm(): void {
      this.start();
   }

   private start(): ChildProcessByStdio<Writable, Socket, Socket> {
      if (this.child) return this.child;
      const child = spawn(corePath(), [], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] }) as unknown as ChildProcessByStdio<Writable, Socket, Socket>;
      this.child = child;
      if (this.lowPriority && child.pid)
         try {
            // The OS keeps an export's work behind the editor's.
            setPriority(child.pid, 10);
         } catch {
            /* Priority is best effort. */
         }
      this.stderr = "";
      // Output of an engine that already stopped never reaches the next one's parser or error text.
      child.stdout.on("data", (data: Buffer) => {
         if (this.child === child) this.receive(data);
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (text: string) => {
         if (this.child === child) this.stderr = (this.stderr + text).slice(-4000);
      });
      child.stdin.on("error", () => undefined);
      const fail = (reason: string) => {
         if (this.child !== child) return;
         this.child = null;
         this.parts = [];
         this.buffered = 0;
         const error = new MediaError(this.stderr.trim().split("\n").at(-1) || reason);
         for (const [id, call] of this.pending) {
            this.pending.delete(id);
            call.reject(call.options.signal?.aborted ? new MediaError("Cancelled", true) : error);
         }
      };
      child.on("error", (error) => fail(`The media engine could not start: ${error.message}`));
      // "close" follows the end of stdout, so replies the engine wrote before it stopped are still delivered.
      child.on("close", (code, signal) => fail(`The media engine stopped unexpectedly (${signal ?? code}).`));
      child.unref();
      child.stdout.unref();
      child.stderr.unref();
      return child;
   }

   private send(id: number, kind: Kind, json: unknown): void {
      const text = Buffer.from(JSON.stringify(json));
      const frame = Buffer.alloc(13 + text.length);
      frame.writeUInt32LE(9 + text.length, 0);
      frame.writeUInt32LE(id, 4);
      frame.writeUInt8(kind, 8);
      frame.writeUInt32LE(text.length, 9);
      text.copy(frame, 13);
      this.start().stdin.write(frame);
   }

   private receive(data: Buffer): void {
      this.parts.push(data);
      this.buffered += data.length;
      while (this.buffered >= 4) {
         const head = this.parts[0]!.length >= 4 ? this.parts[0]! : this.join();
         const total = head.readUInt32LE(0);
         if (this.buffered < 4 + total) return;
         const frame = this.parts[0]!.length >= 4 + total ? this.parts[0]! : this.join();
         const id = frame.readUInt32LE(4);
         const kind = frame.readUInt8(8) as Reply;
         const jsonLength = frame.readUInt32LE(9);
         const json = frame.toString("utf8", 13, 13 + jsonLength);
         const body = frame.subarray(13 + jsonLength, 4 + total);
         if (frame.length === 4 + total) this.parts.shift();
         else this.parts[0] = frame.subarray(4 + total);
         this.buffered -= 4 + total;
         this.dispatch(id, kind, json ? (JSON.parse(json) as unknown) : null, body);
      }
      if (!this.pending.size) this.child?.stdout.unref();
   }

   private join(): Buffer {
      const joined = Buffer.concat(this.parts, this.buffered);
      this.parts = [joined];
      return joined;
   }

   private dispatch(id: number, kind: Reply, value: unknown, body: Buffer): void {
      const call = this.pending.get(id);
      if (!call) return;
      if (kind === Reply.Result) {
         this.pending.delete(id);
         call.resolve(value);
      } else if (kind === Reply.Error) {
         this.pending.delete(id);
         const error = value as { message: string; cancelled: boolean };
         call.reject(new MediaError(error.message, error.cancelled || !!call.options.signal?.aborted));
      } else
         try {
            if (kind === Reply.Chunk) call.options.onChunk?.({ meta: value as Record<string, unknown>, data: body });
            else {
               const progress = value as { fraction: number; stage?: string };
               call.options.onProgress?.(progress.fraction, progress.stage);
            }
         } catch (error) {
            // A consumer that cannot take a chunk ends its call; the engine stops on the cancel.
            this.pending.delete(id);
            this.send(id, Kind.Cancel, {});
            call.reject(error instanceof Error ? error : new Error(String(error)));
         }
   }

   /** Runs one operation. Aborting the signal cancels it in the engine. */
   call<T>(op: string, args: Record<string, unknown>, options: CallOptions = {}): Promise<T> {
      return this.open<T>(op, args, options).result;
   }

   /** Starts an operation and returns a handle that can grant streaming credit while it runs. */
   open<T>(op: string, args: Record<string, unknown>, options: CallOptions = {}): { result: Promise<T>; grant: (bytes: number) => void } {
      const id = this.nextId++;
      const grant = (bytes: number) => {
         if (this.pending.has(id)) this.send(id, Kind.Credit, { bytes });
      };
      if (options.signal?.aborted) {
         const result = Promise.reject(new MediaError("Cancelled", true));
         result.catch(() => undefined);
         return { result, grant };
      }
      const started = performance.now();
      const result = new Promise<T>((resolvePromise, reject) => {
         const abort = () => {
            if (this.pending.has(id)) this.send(id, Kind.Cancel, {});
         };
         const settle = (outcome?: unknown) => {
            options.signal?.removeEventListener("abort", abort);
            recordDiagnostic(`engine:${op}`, performance.now() - started, outcome === undefined ? "ok" : appFailure(outcome).code);
         };
         this.pending.set(id, {
            resolve: (value) => {
               settle();
               resolvePromise(value as T);
            },
            reject: (error) => {
               settle(error);
               reject(error);
            },
            options,
         });
         options.signal?.addEventListener("abort", abort, { once: true });
         const flow = options.credit !== undefined;
         this.send(id, Kind.Request, { op, ...args, ...(flow ? { flow: true, credit: options.credit } : {}) });
         this.child?.stdout.ref();
      });
      return { result, grant };
   }

   stop(): void {
      this.child?.kill();
      this.child = null;
      // A partial reply must not be read as the start of the next engine's output, and no call waits forever.
      this.parts = [];
      this.buffered = 0;
      for (const [id, call] of this.pending) {
         this.pending.delete(id);
         call.reject(new MediaError("Cancelled", true));
      }
   }
}

/** The editor's engine. Exports start their own so a heavy cut never delays scrubbing. */
export const mediaCore = new MediaCore();
