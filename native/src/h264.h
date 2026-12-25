#pragma once
#include "crop.h"
#include "nal.h"

/**
 * Renumbers encoded H.264 pictures so their picture order count runs straight into the copied picture after them.
 * A keyframe that is not an IDR keeps counting from the source's GOP before it, so a decoder that comes from an
 * encoded IDR would sort it, and the pictures after it, before the encoded ones and drop them.
 * Leaves the packets alone when the copied picture starts its own count. False only without memory.
 */
bool h264_count_into(NalFraming framing, AVPacket **encoded, size_t count, const AVPacket *copied);
/** Reads the picture window of a sequence parameter set. */
bool h264_window(Bits *bits, PictureWindow *window);
