#include <stdlib.h>
#include <string.h>
#include <libavutil/mem.h>
#include "crop.h"
#include "h264.h"
#include "media.h"

bool crop_read(const Json *json, Crop *crop) {
   if (!json || json->type != JSON_OBJECT) return false;
   *crop = (Crop){(int)json_int(json, "x", 0), (int)json_int(json, "y", 0), (int)json_int(json, "width", 0), (int)json_int(json, "height", 0), 0, 0};
   return true;
}

static bool drawn_on(const Crop *crop, int width, int height) {
   return !crop->picture_width || (width == crop->picture_width && height == crop->picture_height);
}

bool crop_frame(AVFrame *frame, const Crop *crop) {
   int right = frame->width - crop->x - crop->width, bottom = frame->height - crop->y - crop->height;
   if (crop->x < 0 || crop->y < 0 || crop->width <= 0 || crop->height <= 0 || right < 0 || bottom < 0) return false;
   if (!drawn_on(crop, frame->width, frame->height)) return false;
   frame->crop_left = (size_t)crop->x;
   frame->crop_top = (size_t)crop->y;
   frame->crop_right = (size_t)right;
   frame->crop_bottom = (size_t)bottom;
   return av_frame_apply_cropping(frame, AV_FRAME_CROP_UNALIGNED) >= 0;
}

/** How far a display matrix moves its picture so the upright one starts at 0. */
static int64_t matrix_shift(int32_t across, int32_t down, int width, int height) {
   return -(FFMIN(0, (int64_t)across * width) + FFMIN(0, (int64_t)down * height));
}

void crop_parameters(AVCodecParameters *p, const Crop *crop) {
   /* A window the container added on top belongs to the old size. */
   av_packet_side_data_remove(p->coded_side_data, &p->nb_coded_side_data, AV_PKT_DATA_FRAME_CROPPING);
   const AVPacketSideData *side = av_packet_side_data_get(p->coded_side_data, p->nb_coded_side_data, AV_PKT_DATA_DISPLAYMATRIX);
   if (side && side->size >= 9 * sizeof(int32_t)) {
      int32_t *m = (int32_t *)side->data;
      if (m[6]) m[6] += (int32_t)(matrix_shift(m[0], m[3], crop->width, crop->height) - matrix_shift(m[0], m[3], p->width, p->height));
      if (m[7]) m[7] += (int32_t)(matrix_shift(m[1], m[4], crop->width, crop->height) - matrix_shift(m[1], m[4], p->width, p->height));
   }
   p->width = crop->width;
   p->height = crop->height;
}

void read_offsets(Bits *bits, PictureWindow *window) {
   window->start = bits->at;
   if (read_bits(bits, 1))
      for (int i = 0; i < 4; i++) window->offsets[i] = read_ue(bits);
   window->end = bits->at;
}

static bool hevc_window(Bits *bits, PictureWindow *window) {
   memset(window, 0, sizeof *window);
   bits->at = 16 + 4;
   int layers = (int)read_bits(bits, 3);
   read_bits(bits, 1);
   bits->at += 96;
   int lengths = 0;
   for (int i = 0; i < layers; i++) lengths += (read_bits(bits, 1) ? 88 : 0) + (read_bits(bits, 1) ? 8 : 0);
   if (layers) bits->at += (size_t)(2 * (8 - layers) + lengths);
   read_ue(bits);
   uint32_t chroma = read_ue(bits);
   bool separate = chroma == 3 && read_bits(bits, 1);
   window->width = (int)read_ue(bits);
   window->height = (int)read_ue(bits);
   window->unit_x = !separate && (chroma == 1 || chroma == 2) ? 2 : 1;
   window->unit_y = !separate && chroma == 1 ? 2 : 1;
   read_offsets(bits, window);
   return !bits->overrun;
}

/** Appends a NAL unit, with the window narrowed when it is a sequence header. */
static bool put_cropped(enum AVCodecID codec, NalFraming framing, Str *out, const uint8_t *nal, size_t size, const Crop *crop) {
   bool h264 = codec == AV_CODEC_ID_H264;
   bool header = h264 ? size > 4 && (nal[0] & 0x1F) == 7 : size > 16 && (nal[0] >> 1 & 0x3F) == 33 && !(nal[0] & 1) && !(nal[1] >> 3);
   if (!header) {
      put_framed_nal(framing, out, nal, size);
      return true;
   }
   Bits bits;
   if (!bits_open(&bits, nal, size)) return false;
   PictureWindow w;
   bool ok = h264 ? h264_window(&bits, &w) : hevc_window(&bits, &w);
   if (ok) {
      int width = w.width - (int)(w.offsets[0] + w.offsets[1]) * w.unit_x, height = w.height - (int)(w.offsets[2] + w.offsets[3]) * w.unit_y;
      const int added[4] = {crop->x, width - crop->x - crop->width, crop->y, height - crop->y - crop->height};
      ok = drawn_on(crop, width, height);
      for (int i = 0; i < 4; i++) {
         int unit = i < 2 ? w.unit_x : w.unit_y;
         ok = ok && added[i] >= 0 && !(added[i] % unit);
         w.offsets[i] += (uint32_t)(added[i] / unit);
      }
   }
   if (ok) {
      BitWriter writer = {0};
      str_init(&writer.bytes);
      bits.at = 0;
      copy_bits(&writer, &bits, w.start);
      write_bits(&writer, 1, 1);
      for (int i = 0; i < 4; i++) write_ue(&writer, w.offsets[i]);
      bits.at = w.end;
      copy_until_stop(&writer, &bits);
      put_bits(framing, out, &writer);
      str_free(&writer.bytes);
   }
   free(bits.data);
   return ok;
}

bool crop_extradata(AVCodecParameters *p, const Crop *crop) {
   const uint8_t *x = p->extradata;
   size_t size = (size_t)p->extradata_size, at = 0;
   if (!size) return true;
   Str out;
   str_init(&out);
   bool ok = true;
   if (x[0] != 1) {
      const uint8_t *nal;
      size_t length;
      while (ok && next_nal(x, size, &at, &nal, &length))
         if (length) ok = put_cropped(p->codec_id, (NalFraming){0}, &out, nal, length, crop);
   } else {
      /* avcC holds one list of sequence headers at the front, hvcC several typed lists. */
      bool h264 = p->codec_id == AV_CODEC_ID_H264;
      size_t head = h264 ? 6 : 23;
      ok = size >= head;
      if (ok) str_append(&out, (const char *)x, at = head);
      for (int lists = !ok ? 0 : h264 ? 1 : x[22]; ok && lists--;) {
         int count = x[5] & 0x1F;
         if (!h264) {
            ok = at + 3 <= size;
            if (!ok) break;
            count = x[at + 1] << 8 | x[at + 2];
            str_append(&out, (const char *)x + at, 3);
            at += 3;
         }
         const uint8_t *nal;
         size_t length;
         while (ok && count--)
            ok = framed_nal((NalFraming){2}, x, size, &at, &nal, &length) && put_cropped(p->codec_id, (NalFraming){2}, &out, nal, length, crop);
      }
      if (ok) str_append(&out, (const char *)x + at, size - at);
   }
   uint8_t *data = ok ? av_mallocz(out.length + AV_INPUT_BUFFER_PADDING_SIZE) : NULL;
   if (data) {
      memcpy(data, out.data, out.length);
      av_freep(&p->extradata);
      p->extradata = data;
      p->extradata_size = (int)out.length;
   }
   str_free(&out);
   return data != NULL;
}

bool crop_packet(enum AVCodecID codec, NalFraming framing, AVPacket *packet, const Crop *crop) {
   const uint8_t *nal;
   size_t length;
   bool repeats = false;
   for (size_t at = 0; !repeats && framed_nal(framing, packet->data, (size_t)packet->size, &at, &nal, &length);)
      repeats = length && (codec == AV_CODEC_ID_H264 ? (nal[0] & 0x1F) == 7 : (nal[0] >> 1 & 0x3F) == 33);
   if (!repeats) return true;
   Str out;
   str_init(&out);
   bool ok = true;
   for (size_t at = 0; ok && framed_nal(framing, packet->data, (size_t)packet->size, &at, &nal, &length);)
      if (length) ok = put_cropped(codec, framing, &out, nal, length, crop);
   ok = ok && set_payload(packet, NULL, 0, (const uint8_t *)out.data, out.length);
   str_free(&out);
   return ok;
}
