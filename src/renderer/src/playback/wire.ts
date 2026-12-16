export interface WireChunk<Meta> {
   meta: Meta;
   data: Uint8Array;
}

/** Splits a `media://` response into engine chunks: u32 meta length, u32 data length, meta JSON, data. */
export async function* readChunks<Meta>(body: ReadableStream<Uint8Array>): AsyncGenerator<WireChunk<Meta>> {
   const reader = body.getReader();
   const decoder = new TextDecoder();
   let buffer: Uint8Array = new Uint8Array(0);
   try {
      for (;;) {
         const { done, value } = await reader.read();
         if (done) break;
         buffer = buffer.length ? concat(buffer, value) : value;
         let offset = 0;
         while (buffer.length - offset >= 8) {
            const view = new DataView(buffer.buffer, buffer.byteOffset + offset, 8);
            const metaLength = view.getUint32(0, true);
            const dataLength = view.getUint32(4, true);
            const end = offset + 8 + metaLength + dataLength;
            if (end > buffer.length) break;
            const meta = JSON.parse(decoder.decode(buffer.subarray(offset + 8, offset + 8 + metaLength))) as Meta;
            yield { meta, data: buffer.subarray(offset + 8 + metaLength, end) };
            offset = end;
         }
         buffer = buffer.subarray(offset);
      }
   } finally {
      void reader.cancel().catch(() => {});
   }
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
   const out = new Uint8Array(a.length + b.length);
   out.set(a);
   out.set(b, a.length);
   return out;
}
