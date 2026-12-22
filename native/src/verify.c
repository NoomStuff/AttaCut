#include <math.h>
#include <stdlib.h>
#include <string.h>
#include <libavutil/imgutils.h>
#include <libavutil/md5.h>
#include <libavutil/pixdesc.h>
#include "decode.h"

/* ---- Frame checks ---- */

static bool same_pixels(const AVFrame *a, const AVFrame *b) {
   if (a->format != b->format || a->width != b->width || a->height != b->height) return false;
   const AVPixFmtDescriptor *desc = av_pix_fmt_desc_get((enum AVPixelFormat)a->format);
   int widths[4];
   if (!desc || av_image_fill_linesizes(widths, (enum AVPixelFormat)a->format, a->width) < 0) return false;
   bool rgb = desc->flags & AV_PIX_FMT_FLAG_RGB;
   for (int plane = 0; plane < 4 && a->data[plane]; plane++) {
      int height = !rgb && (plane == 1 || plane == 2) ? AV_CEIL_RSHIFT(a->height, desc->log2_chroma_h) : a->height;
      for (int y = 0; y < height; y++)
         if (memcmp(a->data[plane] + (ptrdiff_t)y * a->linesize[plane], b->data[plane] + (ptrdiff_t)y * b->linesize[plane], (size_t)widths[plane])) return false;
   }
   return true;
}

/** Mean SSIM of the first plane over 8x8 blocks, the same measure the old check used with a 0.9 floor. */
static double luma_ssim(const AVFrame *a, const AVFrame *b) {
   if (a->format != b->format || a->width != b->width || a->height != b->height) return 0;
   const AVPixFmtDescriptor *desc = av_pix_fmt_desc_get((enum AVPixelFormat)a->format);
   if (!desc) return 0;
   bool wide = desc->comp[0].depth > 8;
   double peak = (double)((1 << desc->comp[0].depth) - 1);
   double c1 = (0.01 * peak) * (0.01 * peak), c2 = (0.03 * peak) * (0.03 * peak);
   double total = 0;
   int64_t blocks = 0;
   for (int by = 0; by + 8 <= a->height; by += 8)
      for (int bx = 0; bx + 8 <= a->width; bx += 8) {
         double sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
         for (int y = by; y < by + 8; y++) {
            const uint8_t *ra = a->data[0] + (ptrdiff_t)y * a->linesize[0], *rb = b->data[0] + (ptrdiff_t)y * b->linesize[0];
            for (int x = bx; x < bx + 8; x++) {
               double va = wide ? ((const uint16_t *)ra)[x] : ra[x], vb = wide ? ((const uint16_t *)rb)[x] : rb[x];
               sa += va, sb += vb, saa += va * va, sbb += vb * vb, sab += va * vb;
            }
         }
         double ma = sa / 64, mb = sb / 64;
         double va = saa / 64 - ma * ma, vb = sbb / 64 - mb * mb, cov = sab / 64 - ma * mb;
         total += ((2 * ma * mb + c1) * (2 * cov + c2)) / ((ma * ma + mb * mb + c1) * (va + vb + c2));
         blocks++;
      }
   return blocks ? total / (double)blocks : 0;
}

/** The frame starting closest to `pts`, or NULL when none starts within `tolerance` of it. */
static AVFrame *frame_near(FrameReader *reader, int64_t pts, int64_t tolerance) {
   AVFrame *frame = reader_frame_at(reader, pts);
   if (frame && frame_time(frame) == pts) return frame;
   AVFrame *later = reader_frame_at(reader, pts + tolerance);
   if (later && frame_time(later) > pts && (!frame || frame_time(later) - pts < pts - frame_time(frame))) FFSWAP(AVFrame *, frame, later);
   av_frame_free(&later);
   if (frame && llabs(frame_time(frame) - pts) > tolerance) av_frame_free(&frame);
   return frame;
}

typedef struct {
   FrameReader reader;
   int64_t pts, tolerance;
   AVFrame *frame;
} Side;

static void *find_side(void *data) {
   Side *side = data;
   side->frame = frame_near(&side->reader, side->pts, side->tolerance);
   return NULL;
}

/**
 * Compares output frames with the source frames they came from. Copied frames must match to the
 * bit; encoded frames must keep the picture (SSIM). Times are in each stream's own ticks.
 */
void op_verify(Request *request) {
   const Json *args = request->args;
   const char *source_path = json_string(args, "source"), *output_path = json_string(args, "output");
   const Json *checks = json_get(args, "checks");
   if (!source_path || !output_path || !checks) return send_error(request, "Missing source, output or checks");
   Side source, output;
   if (!reader_open(&source.reader, request, source_path, (int)json_int(args, "sourceStream", -1), 0)) return;
   if (!reader_open(&output.reader, request, output_path, (int)json_int(args, "outputStream", -1), 0)) {
      reader_close(&source.reader);
      return;
   }
   Str json;
   str_init(&json);
   js_begin_object(&json);
   js_key(&json, "checks");
   js_begin_array(&json);
   for (const Json *check = checks->child; check && !request_cancelled(request); check = check->next) {
      source.pts = json_int(check, "source", 0), source.tolerance = 0;
      output.pts = json_int(check, "output", 0), output.tolerance = json_int(check, "outputTolerance", 0);
      pthread_t thread;
      bool threaded = !pthread_create(&thread, NULL, find_side, &output);
      find_side(&source);
      if (threaded) pthread_join(thread, NULL);
      else find_side(&output);
      AVFrame *a = source.frame, *b = output.frame;
      bool encoded = json_bool(check, "encoded", false);
      js_begin_object(&json);
      js_key(&json, "found");
      js_bool(&json, a && b);
      if (a && b) {
         if (encoded) {
            double ssim = luma_ssim(a, b);
            js_key(&json, "ssim");
            js_number(&json, ssim);
            js_key(&json, "match");
            js_bool(&json, ssim >= json_number(args, "minimumSsim", 0.9));
         } else {
            js_key(&json, "match");
            js_bool(&json, same_pixels(a, b));
         }
      }
      js_end_object(&json);
      av_frame_free(&a);
      av_frame_free(&b);
   }
   js_end_array(&json);
   js_end_object(&json);
   reader_close(&source.reader);
   reader_close(&output.reader);
   if (request_cancelled(request)) send_error(request, "Cancelled");
   else send_result(request, &json);
   str_free(&json);
}

/* ---- Packet hashes ---- */

typedef enum { FRAMING_NONE, FRAMING_ANNEXB, FRAMING_LENGTH } Framing;

typedef struct {
   enum AVCodecID codec;
   Framing framing;
   int nal_length;
} Normalizer;

static Normalizer normalizer_for(const AVCodecParameters *p) {
   Normalizer n = {p->codec_id, FRAMING_NONE, 4};
   const uint8_t *x = p->extradata;
   if (p->codec_id == AV_CODEC_ID_H264 || p->codec_id == AV_CODEC_ID_HEVC) {
      n.framing = FRAMING_ANNEXB;
      if (p->codec_id == AV_CODEC_ID_H264 && p->extradata_size >= 7 && x[0] == 1) n.framing = FRAMING_LENGTH, n.nal_length = (x[4] & 3) + 1;
      if (p->codec_id == AV_CODEC_ID_HEVC && p->extradata_size >= 23 && x[0] == 1) n.framing = FRAMING_LENGTH, n.nal_length = (x[21] & 3) + 1;
   }
   return n;
}

static bool picture_nal(enum AVCodecID codec, const uint8_t *nal, size_t size) {
   if (!size) return false;
   if (codec == AV_CODEC_ID_H264) {
      int type = nal[0] & 0x1F;
      return type >= 1 && type <= 5;
   }
   return ((nal[0] >> 1) & 0x3F) <= 31;
}

static void hash_nal(struct AVMD5 *md5, const uint8_t *nal, size_t size) {
   while (size && nal[size - 1] == 0) size--;
   uint8_t length[4] = {(uint8_t)(size >> 24), (uint8_t)(size >> 16), (uint8_t)(size >> 8), (uint8_t)size};
   av_md5_update(md5, length, 4);
   av_md5_update(md5, nal, size);
}

/**
 * Hashes only what decodes to picture or sound. Containers store H.264 and HEVC with start codes or
 * length prefixes and may repeat parameter sets, MPEG-TS wraps AAC in ADTS headers, and copied MPEG-4
 * Part 2 keyframes carry their headers again. None of that is content.
 */
static void hash_packet(const Normalizer *n, const AVPacket *packet, uint8_t out[16]) {
   struct AVMD5 *md5 = av_md5_alloc();
   av_md5_init(md5);
   const uint8_t *data = packet->data;
   size_t size = (size_t)packet->size;
   if (n->framing == FRAMING_LENGTH) {
      size_t at = 0;
      while (at + (size_t)n->nal_length <= size) {
         size_t length = 0;
         for (int i = 0; i < n->nal_length; i++) length = length << 8 | data[at + i];
         at += (size_t)n->nal_length;
         if (length > size - at) length = size - at;
         if (picture_nal(n->codec, data + at, length)) hash_nal(md5, data + at, length);
         at += length;
      }
   } else if (n->framing == FRAMING_ANNEXB) {
      size_t i = 0;
      while (i + 3 <= size) {
         if (!(data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1)) {
            i++;
            continue;
         }
         size_t start = i + 3, end = start;
         while (end + 3 <= size && !(data[end] == 0 && data[end + 1] == 0 && data[end + 2] <= 1)) end++;
         if (end + 3 > size) end = size;
         if (picture_nal(n->codec, data + start, end - start)) hash_nal(md5, data + start, end - start);
         i = end;
      }
   } else if (n->codec == AV_CODEC_ID_AAC && size >= 7 && data[0] == 0xFF && (data[1] & 0xF6) == 0xF0) {
      size_t header = data[1] & 1 ? 7 : 9;
      if (header < size) av_md5_update(md5, data + header, size - header);
   } else if (n->codec == AV_CODEC_ID_MPEG4) {
      size_t at = 0;
      while (at + 4 <= size && !(data[at] == 0 && data[at + 1] == 0 && data[at + 2] == 1 && data[at + 3] == 0xB6)) at++;
      if (at + 4 > size) at = 0;
      av_md5_update(md5, data + at, size - at);
   } else if (n->codec == AV_CODEC_ID_AV1) {
      size_t at = 0;
      while (at < size) {
         uint8_t header = data[at];
         int type = (header >> 3) & 0xF;
         size_t head = 1 + ((header >> 2) & 1), length = size - at - head;
         if (header & 2) {
            length = 0;
            for (int shift = 0; at + head < size && shift < 56; shift += 7) {
               uint8_t byte = data[at + head++];
               length |= (size_t)(byte & 0x7F) << shift;
               if (!(byte & 0x80)) break;
            }
         }
         size_t end = at + head + length > size ? size : at + head + length;
         if (type != 2) av_md5_update(md5, data + at, end - at);
         at = end;
      }
   } else av_md5_update(md5, data, size);
   av_md5_final(md5, out);
   av_free(md5);
}

/**
 * Normalized MD5 of every packet of the given streams in decode order, as one chunk per stream:
 * 16 bytes per packet. With a range (seconds), only packets presented inside it.
 */
void op_hash(Request *request) {
   const Json *args = request->args;
   const char *path = json_string(args, "path");
   const Json *streams = json_get(args, "streams");
   int count = (int)json_length(streams);
   if (!path || count < 1 || count > 64) return send_error(request, "Missing path or streams");
   lower_thread_priority();
   AVFormatContext *format = open_source(request, path);
   if (!format) return;
   int indices[64];
   Normalizer normalizers[64];
   Str hashes[64];
   int n = 0;
   for (const Json *item = streams->child; item; item = item->next) {
      int index = (int)item->number;
      if (index < 0 || index >= (int)format->nb_streams) {
         avformat_close_input(&format);
         return send_error(request, "Stream %d not found", index);
      }
      indices[n] = index;
      normalizers[n] = normalizer_for(format->streams[index]->codecpar);
      str_init(&hashes[n]);
      n++;
   }
   for (unsigned i = 0; i < format->nb_streams; i++) {
      bool wanted = false;
      for (int k = 0; k < n; k++) wanted |= indices[k] == (int)i;
      format->streams[i]->discard = wanted ? AVDISCARD_DEFAULT : AVDISCARD_ALL;
   }
   const Json *range = json_get(args, "range");
   double from = json_number(range, "start", -INFINITY), to = json_number(range, "end", INFINITY);
   double origin = format->start_time == AV_NOPTS_VALUE ? 0 : (double)format->start_time / AV_TIME_BASE;
   if (isfinite(from) && from > 0) avformat_seek_file(format, -1, INT64_MIN, (int64_t)((origin + from) * AV_TIME_BASE), (int64_t)((origin + from) * AV_TIME_BASE), 0);
   AVPacket *packet = av_packet_alloc();
   int code;
   int past = 0;
   while (past < n && (code = av_read_frame(format, packet)) >= 0 && !request_cancelled(request)) {
      for (int k = 0; k < n; k++) {
         if (indices[k] != packet->stream_index) continue;
         AVStream *stream = format->streams[packet->stream_index];
         int64_t pts = packet->pts != AV_NOPTS_VALUE ? packet->pts : packet->dts;
         double time = pts == AV_NOPTS_VALUE ? NAN : (double)pts * av_q2d(stream->time_base) - origin;
         if (!isnan(time) && time >= to) {
            /* Decode order lags presentation order by at most a few frames; a second past the end is past everything. */
            if (time >= to + 1) indices[k] = -1, past++;
            break;
         }
         if (isnan(time) || time >= from) {
            uint8_t hash[16];
            hash_packet(&normalizers[k], packet, hash);
            str_append(&hashes[k], (const char *)hash, 16);
         }
      }
      av_packet_unref(packet);
   }
   av_packet_free(&packet);
   avformat_close_input(&format);
   if (request_cancelled(request)) {
      for (int k = 0; k < n; k++) str_free(&hashes[k]);
      return send_error(request, "Cancelled");
   }
   for (int k = 0; k < n; k++) {
      Str meta;
      str_init(&meta);
      str_printf(&meta, "{\"stream\":%d,\"count\":%zu}", k, hashes[k].length / 16);
      send_chunk(request, &meta, hashes[k].data, hashes[k].length);
      str_free(&meta);
      str_free(&hashes[k]);
   }
   Str done;
   str_init(&done);
   str_append(&done, "{}", 2);
   send_result(request, &done);
   str_free(&done);
}
