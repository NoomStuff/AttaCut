#pragma once
#include <libavcodec/avcodec.h>
#include <libavutil/frame.h>
#include "nal.h"

/** A rectangle of the decoded picture, before rotation, in pixels. */
typedef struct {
   int x, y, width, height;
   /** The picture it was drawn on. A video that changes size partway has others, where it would cut something else. 0 skips the check. */
   int picture_width, picture_height;
} Crop;

/** Reads a request's crop. False when it has none. */
bool crop_read(const Json *json, Crop *crop);
/** Narrows a frame to the rectangle without copying pixels. False when it does not fit this picture. */
bool crop_frame(AVFrame *frame, const Crop *crop);
/** Gives an output stream the cropped size. */
void crop_parameters(AVCodecParameters *parameters, const Crop *crop);
/** Narrows the window in the stream's own H.264 or HEVC headers, so the pictures stay as they are. False when it cannot name this rectangle. */
bool crop_extradata(AVCodecParameters *parameters, const Crop *crop);
/** The same for headers repeated inside a packet. */
bool crop_packet(enum AVCodecID codec, NalFraming framing, AVPacket *packet, const Crop *crop);

/** The part of the coded picture a sequence header shows, and the bits that say so. */
typedef struct {
   size_t start, end;
   int width, height;
   /** Left, right, top and bottom, counted in units of `unit_x` and `unit_y` pixels. */
   uint32_t offsets[4];
   int unit_x, unit_y;
} PictureWindow;

void read_offsets(Bits *bits, PictureWindow *window);
