import type { Chunk, MediaCore } from "./core.ts";

const headers = { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store", "Content-Type": "application/octet-stream" };
/** Bytes the engine may run ahead of the renderer's reads. */
const window = 4 * 1024 * 1024;

/** One engine chunk on the wire: u32 meta length, meta JSON, payload. */
function frame(chunk: Chunk): Uint8Array {
   const meta = Buffer.from(JSON.stringify(chunk.meta));
   const out = Buffer.allocUnsafe(8 + meta.length + chunk.data.length);
   out.writeUInt32LE(meta.length, 0);
   out.writeUInt32LE(chunk.data.length, 4);
   meta.copy(out, 8);
   chunk.data.copy(out, 8 + meta.length);
   return out;
}

/**
 * Streams an engine operation as a response body. The engine only produces what the renderer
 * has read, plus a fixed window, so a paused player holds a bounded amount of decoded data.
 */
export function streamOperation(core: MediaCore, op: string, args: Record<string, unknown>, signal: AbortSignal): Response {
   const cancel = new AbortController();
   const stop = () => cancel.abort();
   signal.addEventListener("abort", stop, { once: true });
   let owed = 0;
   let handle: ReturnType<MediaCore["open"]> | null = null;
   const body = new ReadableStream<Uint8Array>(
      {
         start(controller) {
            handle = core.open(op, args, {
               signal: cancel.signal,
               credit: window,
               onChunk: (chunk) => {
                  const bytes = frame(chunk);
                  controller.enqueue(bytes);
                  owed += chunk.data.length + 64;
                  if ((controller.desiredSize ?? 0) > 0) {
                     handle?.grant(owed);
                     owed = 0;
                  }
               },
            });
            handle.result.then(
               () => controller.close(),
               (error: unknown) => {
                  if (!cancel.signal.aborted) controller.error(error);
               }
            );
         },
         pull() {
            if (owed > 0) handle?.grant(owed);
            owed = 0;
         },
         cancel() {
            stop();
         },
      },
      new ByteLengthQueuingStrategy({ highWaterMark: window })
   );
   return new Response(body, { status: 200, headers });
}

export function badRequest(message: string): Response {
   return new Response(message, { status: 400, headers });
}
