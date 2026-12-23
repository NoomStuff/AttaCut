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

/**
 * Renumbers encoded H.264 pictures so their picture order count runs straight into the copied picture after them.
 * A keyframe that is not an IDR keeps counting from the source's GOP before it, so a decoder that comes from an
 * encoded IDR would sort it, and the pictures after it, before the encoded ones and drop them.
 * Leaves the packets alone when the copied picture starts its own count. False only without memory.
 */
bool h264_count_into(NalFraming framing, AVPacket **encoded, size_t count, const AVPacket *copied);
