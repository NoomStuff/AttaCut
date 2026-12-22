/** Finds pictures that no other picture is built from, so decoding toward a later one can leave them out. */
export type DisposableCheck = (packet: Uint8Array) => boolean;

/** Calls `visit` with the offset of each NAL unit's header. Returning a value stops there. */
function scan<T>(packet: Uint8Array, lengthSize: number, visit: (header: number) => T | undefined): T | undefined {
   if (!lengthSize) {
      for (let at = 0; at + 4 < packet.length; at++)
         if (packet[at] === 0 && packet[at + 1] === 0 && packet[at + 2] === 1) {
            const found = visit(at + 3);
            if (found !== undefined) return found;
         }
      return undefined;
   }
   for (let at = 0; at + lengthSize < packet.length;) {
      let size = 0;
      for (let byte = 0; byte < lengthSize; byte++) size = size * 256 + packet[at + byte]!;
      const found = visit(at + lengthSize);
      if (found !== undefined) return found;
      at += lengthSize + size;
   }
   return undefined;
}

function descriptionBytes(description: AllowSharedBufferSource | undefined): Uint8Array | null {
   if (!description) return null;
   return ArrayBuffer.isView(description) ? new Uint8Array(description.buffer, description.byteOffset, description.byteLength) : new Uint8Array(description);
}

/** A check for one stretch of packets, given in stored order. Codecs it can't read keep every picture. */
export function disposableCheck(config: VideoDecoderConfig): DisposableCheck {
   const description = descriptionBytes(config.description);
   if (config.codec.startsWith("avc")) {
      const lengthSize = description ? (description[4]! & 3) + 1 : 0;
      return (packet) =>
         scan(packet, lengthSize, (header) => {
            const type = packet[header]! & 31;
            return type >= 1 && type <= 5 ? (packet[header]! & 0x60) === 0 : undefined;
         }) ?? false;
   }
   if (config.codec.startsWith("hvc") || config.codec.startsWith("hev")) {
      const lengthSize = description ? (description[21]! & 3) + 1 : 0;
      let highest = 0;
      return (packet) =>
         scan(packet, lengthSize, (header) => {
            const type = (packet[header]! >> 1) & 63;
            if (type > 31) return undefined;
            // Even types below 16 are unused within their own temporal layer, so only the top layer's are safe to drop.
            const layer = packet[header + 1]! & 7;
            highest = Math.max(highest, layer);
            return type < 16 && type % 2 === 0 && layer === highest;
         }) ?? false;
   }
   return () => false;
}
