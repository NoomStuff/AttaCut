#include <stdlib.h>
#include <string.h>
#include "media.h"
#include "nal.h"

/* ---- NAL units ---- */

bool framed_nal(NalFraming framing, const uint8_t *data, size_t size, size_t *at, const uint8_t **nal, size_t *length) {
   if (!framing.length_size) return next_nal(data, size, at, nal, length);
   if (*at + (size_t)framing.length_size > size) return false;
   size_t value = 0;
   for (int i = 0; i < framing.length_size; i++) value = value << 8 | data[(*at)++];
   if (value > size - *at) return false;
   *nal = data + *at;
   *length = value;
   *at += value;
   return true;
}

void put_framed_nal(NalFraming framing, Str *out, const uint8_t *nal, size_t size) {
   if (framing.length_size) {
      uint8_t length[4];
      for (int i = 0; i < framing.length_size; i++) length[i] = (uint8_t)(size >> (8 * (framing.length_size - 1 - i)));
      str_append(out, (const char *)length, (size_t)framing.length_size);
   } else str_append(out, "\0\0\0\1", 4);
   str_append(out, (const char *)nal, size);
}

bool set_payload(AVPacket *packet, const uint8_t *prefix, size_t prefix_size, const uint8_t *body, size_t body_size) {
   AVBufferRef *buffer = av_buffer_allocz(prefix_size + body_size + AV_INPUT_BUFFER_PADDING_SIZE);
   if (!buffer) return false;
   if (prefix_size) memcpy(buffer->data, prefix, prefix_size);
   memcpy(buffer->data + prefix_size, body, body_size);
   av_buffer_unref(&packet->buf);
   packet->buf = buffer;
   packet->data = buffer->data;
   packet->size = (int)(prefix_size + body_size);
   return true;
}

/* ---- Bits ---- */

bool bits_open(Bits *bits, const uint8_t *nal, size_t size) {
   memset(bits, 0, sizeof *bits);
   bits->data = malloc(size + 1);
   if (!bits->data) return false;
   int zeros = 0;
   for (size_t i = 0; i < size; i++) {
      if (zeros >= 2 && nal[i] == 3) {
         zeros = 0;
         continue;
      }
      zeros = nal[i] ? 0 : zeros + 1;
      bits->data[bits->size++] = nal[i];
   }
   return true;
}

uint32_t read_bits(Bits *bits, int count) {
   uint32_t value = 0;
   while (count--) {
      size_t byte = bits->at / 8;
      if (byte >= bits->size) bits->overrun = true;
      value = value << 1 | (byte < bits->size ? bits->data[byte] >> (7 - bits->at % 8) & 1 : 0);
      bits->at++;
   }
   return value;
}

uint32_t read_ue(Bits *bits) {
   int zeros = 0;
   while (!bits->overrun && zeros < 32 && !read_bits(bits, 1)) zeros++;
   return zeros < 32 ? ((uint32_t)1 << zeros) - 1 + read_bits(bits, zeros) : 0;
}

int32_t read_se(Bits *bits) {
   uint32_t value = read_ue(bits);
   return value & 1 ? (int32_t)(value / 2 + 1) : -(int32_t)(value / 2);
}

void write_bits(BitWriter *writer, uint32_t value, int count) {
   while (count--) {
      writer->partial = (uint8_t)(writer->partial << 1 | (value >> count & 1));
      if (++writer->filled < 8) continue;
      str_append(&writer->bytes, (const char *)&writer->partial, 1);
      writer->filled = 0;
   }
}

void write_ue(BitWriter *writer, uint32_t value) {
   int width = av_log2(value + 1);
   write_bits(writer, 0, width);
   write_bits(writer, value + 1, width + 1);
}

void copy_bits(BitWriter *writer, Bits *from, size_t until) {
   while (from->at < until) {
      if (!writer->filled && !(from->at % 8) && until - from->at >= 8) {
         size_t bytes = (until - from->at) / 8;
         str_append(&writer->bytes, (const char *)from->data + from->at / 8, bytes);
         from->at += bytes * 8;
      } else write_bits(writer, read_bits(from, 1), 1);
   }
}

void put_bits(NalFraming framing, Str *out, BitWriter *writer) {
   if (writer->filled) write_bits(writer, 0, 8 - writer->filled);
   Str escaped;
   str_init(&escaped);
   const char *data = writer->bytes.data;
   size_t from = 0;
   int zeros = 0;
   for (size_t i = 0; i < writer->bytes.length; i++) {
      if (zeros >= 2 && (uint8_t)data[i] <= 3) {
         str_append(&escaped, data + from, i - from);
         str_append(&escaped, "\3", 1);
         from = i;
         zeros = 0;
      }
      zeros = data[i] ? 0 : zeros + 1;
   }
   str_append(&escaped, data + from, writer->bytes.length - from);
   put_framed_nal(framing, out, (const uint8_t *)escaped.data, escaped.length);
   str_free(&escaped);
}

void copy_until_stop(BitWriter *writer, Bits *bits) {
   /* The stop bit is the last one set; only padding follows it. */
   size_t end = bits->size * 8;
   while (end > bits->at && !(bits->data[(end - 1) / 8] >> (7 - (end - 1) % 8) & 1)) end--;
   copy_bits(writer, bits, end);
}
