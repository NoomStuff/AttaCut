#include <stdlib.h>
#include <string.h>
#include "h264.h"
#include "media.h"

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

/** Bits of a NAL unit without its emulation prevention bytes. Reads past the end give zeros and set `overrun`. */
typedef struct {
   uint8_t *data;
   size_t size;
   size_t at;
   bool overrun;
} Bits;

static bool bits_open(Bits *bits, const uint8_t *nal, size_t size) {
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

static uint32_t read_bits(Bits *bits, int count) {
   uint32_t value = 0;
   while (count--) {
      size_t byte = bits->at / 8;
      if (byte >= bits->size) bits->overrun = true;
      value = value << 1 | (byte < bits->size ? bits->data[byte] >> (7 - bits->at % 8) & 1 : 0);
      bits->at++;
   }
   return value;
}

static uint32_t read_ue(Bits *bits) {
   int zeros = 0;
   while (!bits->overrun && zeros < 32 && !read_bits(bits, 1)) zeros++;
   return zeros < 32 ? ((uint32_t)1 << zeros) - 1 + read_bits(bits, zeros) : 0;
}

static int32_t read_se(Bits *bits) {
   uint32_t value = read_ue(bits);
   return value & 1 ? (int32_t)(value / 2 + 1) : -(int32_t)(value / 2);
}

typedef struct {
   Str bytes;
   uint8_t partial;
   int filled;
} BitWriter;

static void write_bits(BitWriter *writer, uint32_t value, int count) {
   while (count--) {
      writer->partial = (uint8_t)(writer->partial << 1 | (value >> count & 1));
      if (++writer->filled < 8) continue;
      str_append(&writer->bytes, (const char *)&writer->partial, 1);
      writer->filled = 0;
   }
}

static void write_ue(BitWriter *writer, uint32_t value) {
   int width = av_log2(value + 1);
   write_bits(writer, 0, width);
   write_bits(writer, value + 1, width + 1);
}

static void copy_bits(BitWriter *writer, Bits *from, size_t until) {
   while (from->at < until) {
      if (!writer->filled && !(from->at % 8) && until - from->at >= 8) {
         size_t bytes = (until - from->at) / 8;
         str_append(&writer->bytes, (const char *)from->data + from->at / 8, bytes);
         from->at += bytes * 8;
      } else write_bits(writer, read_bits(from, 1), 1);
   }
}

/** Finishes a rewritten NAL unit: zero bits up to a whole byte, then emulation prevention. */
static void put_bits(NalFraming framing, Str *out, BitWriter *writer) {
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

/* ---- Headers ---- */

enum { NAL_SLICE = 1, NAL_IDR = 5, NAL_SPS = 7, NAL_PPS = 8 };

typedef struct {
   bool known;
   bool separate_planes;
   bool frames_only;
   int frame_num_bits;
   int order_type;
   int order_bits;
   int references;
   /** Where the fields for frame numbers and picture order start and end. */
   size_t counts_start, counts_end;
} Sps;

typedef struct {
   bool known;
   uint32_t sps;
   bool bottom_order;
} Pps;

typedef struct {
   Sps sps[32];
   Pps pps[256];
} ParameterSets;

typedef struct {
   const Sps *sps;
   bool bottom_order;
   uint32_t frame_num;
   uint32_t order_lsb;
   size_t pps_at, planes_at, frame_num_at, order_at;
} Slice;

static void skip_scaling_list(Bits *bits, int size) {
   int last = 8, next = 8;
   for (int i = 0; i < size; i++) {
      if (next) next = (last + read_se(bits) + 256) % 256;
      if (next) last = next;
   }
}

static void read_sps(ParameterSets *sets, Bits *bits) {
   Sps sps = {0};
   bits->at = 8;
   uint32_t profile = read_bits(bits, 8);
   read_bits(bits, 16);
   uint32_t id = read_ue(bits);
   static const uint8_t high[] = {100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135};
   if (memchr(high, (int)profile, sizeof high)) {
      uint32_t chroma = read_ue(bits);
      if (chroma == 3) sps.separate_planes = read_bits(bits, 1);
      read_ue(bits);
      read_ue(bits);
      read_bits(bits, 1);
      if (read_bits(bits, 1))
         for (int i = 0; i < (chroma == 3 ? 12 : 8); i++)
            if (read_bits(bits, 1)) skip_scaling_list(bits, i < 6 ? 16 : 64);
   }
   sps.counts_start = bits->at;
   sps.frame_num_bits = (int)read_ue(bits) + 4;
   sps.order_type = (int)read_ue(bits);
   if (sps.order_type == 0) sps.order_bits = (int)read_ue(bits) + 4;
   else if (sps.order_type == 1) {
      read_bits(bits, 1);
      read_se(bits);
      read_se(bits);
      for (uint32_t i = read_ue(bits); i && !bits->overrun; i--) read_se(bits);
   }
   sps.counts_end = bits->at;
   sps.references = (int)read_ue(bits);
   read_bits(bits, 1);
   read_ue(bits);
   read_ue(bits);
   sps.frames_only = read_bits(bits, 1);
   sps.known = !bits->overrun && sps.frame_num_bits <= 16 && sps.order_bits <= 16;
   if (id < 32) sets->sps[id] = sps;
}

static void read_pps(ParameterSets *sets, Bits *bits) {
   Pps pps = {0};
   bits->at = 8;
   uint32_t id = read_ue(bits);
   pps.sps = read_ue(bits);
   read_bits(bits, 1);
   pps.bottom_order = read_bits(bits, 1);
   pps.known = !bits->overrun;
   if (id < 256) sets->pps[id] = pps;
}

static bool read_slice(const ParameterSets *sets, Bits *bits, Slice *slice) {
   memset(slice, 0, sizeof *slice);
   bool idr = (bits->data[0] & 0x1F) == NAL_IDR;
   bits->at = 8;
   read_ue(bits);
   read_ue(bits);
   slice->pps_at = bits->at;
   uint32_t id = read_ue(bits);
   slice->planes_at = bits->at;
   if (id >= 256 || !sets->pps[id].known || sets->pps[id].sps >= 32 || !sets->sps[sets->pps[id].sps].known) return false;
   const Sps *sps = slice->sps = &sets->sps[sets->pps[id].sps];
   if (sps->separate_planes) read_bits(bits, 2);
   slice->frame_num_at = bits->at;
   slice->frame_num = read_bits(bits, sps->frame_num_bits);
   bool field = !sps->frames_only && read_bits(bits, 1);
   if (field) read_bits(bits, 1);
   if (idr) read_ue(bits);
   slice->order_at = bits->at;
   slice->order_lsb = read_bits(bits, sps->order_bits);
   slice->bottom_order = sets->pps[id].bottom_order && !field;
   return !bits->overrun;
}

/* ---- Renumbering ---- */

/** Picture counts of the encoded run, continued across the encoder's own short counters. */
typedef struct {
   int64_t frame_num, order_msb, order_lsb;
} Counts;

static void count_slice(Counts *counts, const Slice *slice, bool idr, bool reference, int64_t *frame_num, int64_t *order) {
   if (idr) memset(counts, 0, sizeof *counts);
   int64_t frame_limit = (int64_t)1 << slice->sps->frame_num_bits;
   *frame_num = counts->frame_num - counts->frame_num % frame_limit + slice->frame_num;
   if (*frame_num < counts->frame_num) *frame_num += frame_limit;
   counts->frame_num = *frame_num;
   if (slice->sps->order_type) {
      /* The encoder counts pictures in decode order when it has no B-frames. */
      *order = 2 * *frame_num;
      return;
   }
   int64_t limit = (int64_t)1 << slice->sps->order_bits, msb = counts->order_msb, lsb = slice->order_lsb;
   if (lsb < counts->order_lsb && counts->order_lsb - lsb >= limit / 2) msb += limit;
   else if (lsb > counts->order_lsb && lsb - counts->order_lsb > limit / 2) msb -= limit;
   *order = msb + lsb;
   if (reference) {
      counts->order_msb = msb;
      counts->order_lsb = lsb;
   }
}

typedef struct {
   ParameterSets sets;
   Counts counts;
   /** The copied stream's counter widths, which the encoded headers take over. */
   int frame_num_bits, order_bits;
   int references;
   /** The copied picture's order, our highest one and that of our last reference, and what ours move by to meet it. */
   int64_t copied_order, highest, reference, shift;
   /** The headers' new layout, see `lay_out`. */
   int width;
   uint32_t pps_id;
   bool bottom_order;
} Renumber;

/**
 * Coded picture data starts on a byte boundary, so headers may only grow or shrink by whole bytes. The counters
 * change width; a longer parameter set id adds bits in pairs, and an empty bottom field offset adds one.
 */
static bool lay_out(Renumber *r) {
   const Pps *pps = NULL;
   for (int i = 0; i < 256 && !pps; i++)
      if (r->sets.pps[i].known) pps = &r->sets.pps[i];
   if (!pps || pps->sps >= 32 || !r->sets.sps[pps->sps].known) return false;
   const Sps *sps = &r->sets.sps[pps->sps];
   static const uint32_t ids[] = {0, 1, 3, 7};
   for (r->width = r->frame_num_bits;; r->width = r->width > 4 ? r->width - 1 : 5) {
      int added = r->width + r->order_bits - sps->frame_num_bits - sps->order_bits;
      if (pps->bottom_order && sps->order_type) added += 3;
      int missing = ((-added) % 8 + 8) % 8;
      r->bottom_order = pps->bottom_order || missing % 2;
      r->pps_id = ids[missing / 2];
      /* Interlaced pictures already have the offset, so an odd bit has to come from the counter. */
      if (!(missing % 2 && pps->bottom_order)) return true;
   }
}

/**
 * Frame numbers still jump at the copied picture, and decoders fill the jump with up to `references` stand-ins that
 * count on from our last picture, or with a whole round of numbers when ours are wider than the copied ones. They have
 * to stay below the copied one, or its B-frames refer to them. The count may not jump by more than half of its range,
 * or it reads as a step back.
 */
static void place_order(Renumber *r) {
   int stand_ins = r->width > r->frame_num_bits ? 1 << r->frame_num_bits : r->references;
   r->shift = r->copied_order - FFMIN(2 * stand_ins + 4 + r->highest, (1 << (r->order_bits - 1)) + r->reference);
}

static void copy_until_stop(BitWriter *writer, Bits *bits) {
   /* The stop bit is the last one set; only padding follows it. */
   size_t end = bits->size * 8;
   while (end > bits->at && !(bits->data[(end - 1) / 8] >> (7 - (end - 1) % 8) & 1)) end--;
   copy_bits(writer, bits, end);
}

static void rewrite_sps(const Renumber *r, BitWriter *writer, Bits *bits) {
   bits->at = 32;
   const Sps *sps = &r->sets.sps[read_ue(bits) & 31];
   bits->at = 0;
   copy_bits(writer, bits, sps->counts_start);
   write_ue(writer, (uint32_t)r->width - 4);
   write_ue(writer, 0);
   write_ue(writer, (uint32_t)r->order_bits - 4);
   bits->at = sps->counts_end;
   copy_until_stop(writer, bits);
}

static void rewrite_pps(const Renumber *r, BitWriter *writer, Bits *bits) {
   bits->at = 0;
   copy_bits(writer, bits, 8);
   read_ue(bits);
   write_ue(writer, r->pps_id);
   write_ue(writer, read_ue(bits));
   write_bits(writer, read_bits(bits, 1), 1);
   read_bits(bits, 1);
   write_bits(writer, r->bottom_order, 1);
   copy_until_stop(writer, bits);
}

static bool rewrite_slice(Renumber *r, BitWriter *writer, Bits *bits) {
   Slice slice;
   if (!read_slice(&r->sets, bits, &slice)) return false;
   int64_t frame_num, order;
   count_slice(&r->counts, &slice, (bits->data[0] & 0x1F) == NAL_IDR, bits->data[0] >> 5 & 3, &frame_num, &order);
   bits->at = 0;
   copy_bits(writer, bits, slice.pps_at);
   write_ue(writer, r->pps_id);
   bits->at = slice.planes_at;
   copy_bits(writer, bits, slice.frame_num_at);
   write_bits(writer, (uint32_t)(frame_num & ((1 << r->width) - 1)), r->width);
   bits->at = slice.frame_num_at + (size_t)slice.sps->frame_num_bits;
   copy_bits(writer, bits, slice.order_at);
   write_bits(writer, (uint32_t)((order + r->shift) & ((1 << r->order_bits) - 1)), r->order_bits);
   /* Without a count of its own the encoder shows bottom fields one after their top field. */
   if (slice.bottom_order && slice.sps->order_type) write_bits(writer, 2, 3);
   else if (r->bottom_order && !slice.bottom_order) write_ue(writer, 0);
   bits->at = slice.order_at + (size_t)slice.sps->order_bits;
   copy_bits(writer, bits, bits->size * 8);
   return true;
}

static bool renumber_packet(Renumber *r, NalFraming framing, AVPacket *packet) {
   Str out;
   str_init(&out);
   bool ok = true;
   const uint8_t *nal;
   size_t length;
   /* Parameter sets first: the layout depends on both. */
   for (int pass = 0; ok && pass < 2; pass++) {
      for (size_t at = 0; ok && framed_nal(framing, packet->data, (size_t)packet->size, &at, &nal, &length);) {
         int type = length ? nal[0] & 0x1F : 0;
         bool set = type == NAL_SPS || type == NAL_PPS;
         if (!length || (!pass && !set)) continue;
         if (!set && type != NAL_SLICE && type != NAL_IDR) {
            put_framed_nal(framing, &out, nal, length);
            continue;
         }
         Bits bits;
         if (!(ok = bits_open(&bits, nal, length))) break;
         BitWriter writer = {0};
         str_init(&writer.bytes);
         if (!pass) type == NAL_SPS ? read_sps(&r->sets, &bits) : read_pps(&r->sets, &bits);
         else {
            if (type == NAL_SPS) rewrite_sps(r, &writer, &bits);
            else if (type == NAL_PPS) rewrite_pps(r, &writer, &bits);
            else ok = rewrite_slice(r, &writer, &bits);
            put_bits(framing, &out, &writer);
         }
         str_free(&writer.bytes);
         free(bits.data);
      }
      if (!pass && (ok = ok && lay_out(r))) place_order(r);
   }
   ok = ok && set_payload(packet, NULL, 0, (const uint8_t *)out.data, out.length);
   str_free(&out);
   return ok;
}

/** The picture order count a copied packet starts from, or false when it does not depend on the pictures before it. */
static bool continued_order(NalFraming framing, const AVPacket *packet, Sps *sps, uint32_t *order_lsb) {
   ParameterSets *sets = calloc(1, sizeof *sets);
   bool continued = false, done = !sets;
   const uint8_t *nal;
   size_t length;
   for (size_t at = 0; !done && framed_nal(framing, packet->data, (size_t)packet->size, &at, &nal, &length);) {
      if (!length) continue;
      int type = nal[0] & 0x1F;
      if (type != NAL_SPS && type != NAL_PPS && type != NAL_SLICE && type != NAL_IDR) continue;
      Bits bits;
      if (!bits_open(&bits, nal, length)) break;
      if (type == NAL_SPS) read_sps(sets, &bits);
      else if (type == NAL_PPS) read_pps(sets, &bits);
      else {
         Slice slice;
         done = true;
         if (type == NAL_SLICE && read_slice(sets, &bits, &slice) && slice.sps->order_type == 0) {
            continued = true;
            *sps = *slice.sps;
            *order_lsb = slice.order_lsb;
         }
      }
      free(bits.data);
   }
   free(sets);
   return continued;
}

/** Where the last run of encoded pictures stops counting: its highest order, and its last reference's. False when a header cannot be read. */
static bool last_order(NalFraming framing, AVPacket **packets, size_t count, int64_t *highest, int64_t *reference) {
   ParameterSets *sets = calloc(1, sizeof *sets);
   if (!sets) return false;
   Counts counts = {0};
   bool ok = true, found = false;
   for (size_t i = 0; ok && i < count; i++) {
      const uint8_t *nal;
      size_t length;
      for (size_t at = 0; ok && framed_nal(framing, packets[i]->data, (size_t)packets[i]->size, &at, &nal, &length);) {
         int type = length ? nal[0] & 0x1F : 0;
         if (type != NAL_SPS && type != NAL_PPS && type != NAL_SLICE && type != NAL_IDR) continue;
         Bits bits;
         if (!bits_open(&bits, nal, length)) {
            ok = false;
            break;
         }
         if (type == NAL_SPS) read_sps(sets, &bits);
         else if (type == NAL_PPS) read_pps(sets, &bits);
         else {
            Slice slice;
            int64_t frame_num, order;
            ok = read_slice(sets, &bits, &slice);
            if (ok) {
               count_slice(&counts, &slice, type == NAL_IDR, nal[0] >> 5 & 3, &frame_num, &order);
               *highest = found && type != NAL_IDR ? FFMAX(*highest, order) : order;
               if (nal[0] >> 5 & 3) *reference = order;
               found = true;
            }
         }
         free(bits.data);
      }
   }
   free(sets);
   return ok && found;
}

bool h264_count_into(NalFraming framing, AVPacket **encoded, size_t count, const AVPacket *copied) {
   Sps sps;
   uint32_t order_lsb;
   int64_t highest, reference = 0;
   if (!count || !continued_order(framing, copied, &sps, &order_lsb) || !last_order(framing, encoded, count, &highest, &reference)) return true;
   Renumber *r = calloc(1, sizeof *r);
   if (!r) return false;
   r->frame_num_bits = sps.frame_num_bits;
   r->order_bits = sps.order_bits;
   r->references = sps.references;
   r->copied_order = order_lsb;
   r->highest = highest;
   r->reference = reference;
   bool ok = true;
   for (size_t i = 0; ok && i < count; i++) ok = renumber_packet(r, framing, encoded[i]);
   free(r);
   return ok;
}
