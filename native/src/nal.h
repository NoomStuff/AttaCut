#pragma once
#include <libavcodec/avcodec.h>
#include "json.h"

/** How a stream frames its NAL units: with start codes, or with big-endian lengths of this many bytes. */
typedef struct {
   int length_size;
} NalFraming;

/** Steps through the NAL units of a packet in either framing, from `*at`. */
bool framed_nal(NalFraming framing, const uint8_t *data, size_t size, size_t *at, const uint8_t **nal, size_t *length);
void put_framed_nal(NalFraming framing, Str *out, const uint8_t *nal, size_t size);
/** Gives a packet a new payload of its own: `prefix`, then `body`. */
bool set_payload(AVPacket *packet, const uint8_t *prefix, size_t prefix_size, const uint8_t *body, size_t body_size);

/** Bits of a NAL unit without its emulation prevention bytes. Reads past the end give zeros and set `overrun`. */
typedef struct {
   uint8_t *data;
   size_t size;
   size_t at;
   bool overrun;
} Bits;

bool bits_open(Bits *bits, const uint8_t *nal, size_t size);
uint32_t read_bits(Bits *bits, int count);
uint32_t read_ue(Bits *bits);
int32_t read_se(Bits *bits);

typedef struct {
   Str bytes;
   uint8_t partial;
   int filled;
} BitWriter;

void write_bits(BitWriter *writer, uint32_t value, int count);
void write_ue(BitWriter *writer, uint32_t value);
void copy_bits(BitWriter *writer, Bits *from, size_t until);
/** Copies the rest of a header, up to and including its stop bit. */
void copy_until_stop(BitWriter *writer, Bits *bits);
/** Finishes a rewritten NAL unit: zero bits up to a whole byte, then emulation prevention. */
void put_bits(NalFraming framing, Str *out, BitWriter *writer);
