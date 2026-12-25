#include "media.h"
#include <stdlib.h>
#include <string.h>
#include <libavutil/avstring.h>
#include <libavutil/pixdesc.h>

static void *grow(void *data, size_t size) {
   void *next = realloc(data, size);
   if (!next) abort();
   return next;
}

/** MP4 and Matroska headers carry everything packet reads need, unless a stream leaves its size or codec out. */
static bool header_describes(const AVFormatContext *format) {
   if (!strstr(format->iformat->name, "mov") && !strstr(format->iformat->name, "matroska")) return false;
   for (unsigned i = 0; i < format->nb_streams; i++) {
      const AVCodecParameters *p = format->streams[i]->codecpar;
      if (p->codec_type == AVMEDIA_TYPE_VIDEO && (p->codec_id == AV_CODEC_ID_NONE || p->width <= 0)) return false;
   }
   return format->nb_streams > 0;
}

static AVFormatContext *open_format(Request *request, const char *path, bool packets, int *error) {
   AVFormatContext *format = avformat_alloc_context();
   if (!format) {
      *error = AVERROR(ENOMEM);
      return NULL;
   }
   format->interrupt_callback.callback = request_interrupt;
   format->interrupt_callback.opaque = request;
   format->flags |= AVFMT_FLAG_GENPTS;
   AVDictionary *options = NULL;
   /* Large probes find late-starting audio in transport streams; indexed formats stop early anyway. */
   av_dict_set(&options, "probesize", "50000000", 0);
   av_dict_set(&options, "analyzeduration", "10000000", 0);
   int code = avformat_open_input(&format, path, NULL, &options);
   av_dict_free(&options);
   if (code < 0) {
      *error = code;
      return NULL;
   }
   if (!packets || !header_describes(format)) code = avformat_find_stream_info(format, NULL);
   if (code < 0) {
      avformat_close_input(&format);
      *error = code;
      return NULL;
   }
   /* AVI stores no display times. FFmpeg would fill in the next frame's decode time, one frame late unless frames are reordered. */
   int video = primary_video_index(format);
   if (video >= 0 && !strcmp(format->iformat->name, "avi") && !format->streams[video]->codecpar->video_delay) format->flags &= ~AVFMT_FLAG_GENPTS;
   *error = 0;
   return format;
}

int read_packet(AVFormatContext *format, AVPacket *packet) {
   int code = av_read_frame(format, packet);
   if (code >= 0 && packet->pts == AV_NOPTS_VALUE && !(format->flags & AVFMT_FLAG_GENPTS)) packet->pts = packet->dts;
   return code;
}

static AVFormatContext *open_or_report(Request *request, const char *path, bool packets) {
   int error = 0;
   AVFormatContext *format = open_format(request, path, packets, &error);
   if (!format) {
      if (request_cancelled(request)) send_error(request, "Cancelled");
      else if (error == AVERROR(ENOENT)) send_error(request, "The video file is missing.");
      else if (error == AVERROR_INVALIDDATA) send_error(request, "This file is not a video AttaCut can read.");
      else send_av_error(request, error, "Could not open the video");
   }
   return format;
}

AVFormatContext *open_source(Request *request, const char *path) { return open_or_report(request, path, false); }

AVFormatContext *reopen_source(Request *request, const char *path) {
   int error = 0;
   return open_format(request, path, false, &error);
}

AVFormatContext *open_packets(Request *request, const char *path) { return open_or_report(request, path, true); }

int primary_video_index(const AVFormatContext *format) {
   for (unsigned i = 0; i < format->nb_streams; i++) {
      const AVStream *stream = format->streams[i];
      if (stream->codecpar->codec_type == AVMEDIA_TYPE_VIDEO && !(stream->disposition & AV_DISPOSITION_ATTACHED_PIC)) return (int)i;
   }
   return -1;
}

void read_only(AVFormatContext *format, int index) {
   for (unsigned i = 0; i < format->nb_streams; i++) format->streams[i]->discard = (int)i == index ? AVDISCARD_DEFAULT : AVDISCARD_ALL;
}

bool seek_start(AVFormatContext *format, int index) {
   const AVStream *stream = format->streams[index];
   int64_t start = known_time(stream->start_time);
   bool bytes = !(format->iformat->flags & AVFMT_NO_BYTE_SEEK);
   /* Transport streams land late on timestamp seeks. ASF lands late when asked for a positive start, and drops a packet after a byte seek. */
   if (bytes && (format->iformat->flags & AVFMT_TS_DISCONT) && av_seek_frame(format, -1, 0, AVSEEK_FLAG_BYTE) >= 0) return true;
   if (avformat_seek_file(format, index, INT64_MIN, FFMIN(start, 0), start, 0) >= 0 || !bytes) return false;
   return av_seek_frame(format, -1, 0, AVSEEK_FLAG_BYTE) >= 0;
}

bool seek_by_picture(AVFormatContext *format, int64_t time) {
   int video = primary_video_index(format);
   if (video < 0 || !strstr(format->iformat->name, "matroska")) return false;
   const AVStream *stream = format->streams[video];
   int64_t target = av_rescale_q(time - AV_TIME_BASE, AV_TIME_BASE_Q, stream->time_base);
   return target > known_time(stream->start_time) && av_seek_frame(format, video, target, AVSEEK_FLAG_BACKWARD) >= 0;
}

AVCodecContext *open_decoder(const AVStream *stream, int threads, int *error) {
   const AVCodec *codec = avcodec_find_decoder(stream->codecpar->codec_id);
   if (!codec) {
      *error = AVERROR_DECODER_NOT_FOUND;
      return NULL;
   }
   AVCodecContext *context = avcodec_alloc_context3(codec);
   if (!context) {
      *error = AVERROR(ENOMEM);
      return NULL;
   }
   int code = avcodec_parameters_to_context(context, stream->codecpar);
   if (code >= 0) {
      context->pkt_timebase = stream->time_base;
      context->thread_count = threads;
      code = avcodec_open2(context, codec, NULL);
   }
   if (code < 0) {
      avcodec_free_context(&context);
      *error = code;
      return NULL;
   }
   return context;
}

double ticks_seconds(int64_t ticks, AVRational base) { return (double)ticks * base.num / base.den; }

void table_init(PacketTable *table) { memset(table, 0, sizeof *table); }

void table_free(PacketTable *table) {
   free(table->pts);
   free(table->dts);
   free(table->duration);
   free(table->key);
   table_init(table);
}

void table_push(PacketTable *table, int64_t pts, int64_t dts, int64_t duration, bool key) {
   if (table->count == table->capacity) {
      table->capacity = table->capacity ? table->capacity * 2 : 1024;
      table->pts = grow(table->pts, table->capacity * sizeof *table->pts);
      table->dts = grow(table->dts, table->capacity * sizeof *table->dts);
      table->duration = grow(table->duration, table->capacity * sizeof *table->duration);
      table->key = grow(table->key, table->capacity);
   }
   table->pts[table->count] = pts;
   table->dts[table->count] = dts;
   table->duration[table->count] = (int32_t)(duration > INT32_MAX ? INT32_MAX : duration < 0 ? 0 : duration);
   table->key[table->count] = key;
   table->count++;
}

typedef struct {
   int64_t pts, dts;
   int32_t duration;
   uint8_t key;
} Row;

static int compare_rows(const void *a, const void *b) {
   const Row *x = a, *y = b;
   return x->pts < y->pts ? -1 : x->pts > y->pts;
}

static int compare_values(const void *a, const void *b) {
   int64_t x = *(const int64_t *)a, y = *(const int64_t *)b;
   return (x > y) - (x < y);
}

void table_sort_values(int64_t *values, size_t count) { qsort(values, count, sizeof *values, compare_values); }

void table_sort(PacketTable *table) {
   bool ordered = true;
   for (size_t i = 1; i < table->count && ordered; i++) ordered = table->pts[i - 1] < table->pts[i];
   if (ordered) return;
   Row *rows = grow(NULL, table->count * sizeof *rows + 1);
   for (size_t i = 0; i < table->count; i++) rows[i] = (Row){table->pts[i], table->dts[i], table->duration[i], table->key[i]};
   qsort(rows, table->count, sizeof *rows, compare_rows);
   size_t kept = 0;
   for (size_t i = 0; i < table->count; i++) {
      if (kept && rows[kept - 1].pts == rows[i].pts) {
         rows[kept - 1].key |= rows[i].key;
         continue;
      }
      rows[kept++] = rows[i];
   }
   for (size_t i = 0; i < kept; i++) {
      table->pts[i] = rows[i].pts;
      table->dts[i] = rows[i].dts;
      table->duration[i] = rows[i].duration;
      table->key[i] = rows[i].key;
   }
   table->count = kept;
   free(rows);
}

void write_doubles(Str *out, const int64_t *values, size_t count) {
   double *doubles = grow(NULL, count * sizeof(double) + 1);
   for (size_t i = 0; i < count; i++) doubles[i] = (double)values[i];
   str_append(out, (const char *)doubles, count * sizeof(double));
   free(doubles);
}

void js_base64(Str *s, const uint8_t *data, size_t length) {
   static const char alphabet[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
   Str text;
   str_init(&text);
   for (size_t i = 0; i < length; i += 3) {
      uint32_t value = (uint32_t)data[i] << 16 | (i + 1 < length ? (uint32_t)data[i + 1] << 8 : 0) | (i + 2 < length ? data[i + 2] : 0);
      char quad[4] = {alphabet[value >> 18 & 63], alphabet[value >> 12 & 63], i + 1 < length ? alphabet[value >> 6 & 63] : '=',
                      i + 2 < length ? alphabet[value & 63] : '='};
      str_append(&text, quad, 4);
   }
   js_string(s, text.data ? text.data : "");
   str_free(&text);
}

/** Removes emulation prevention bytes from a NAL unit so its fields can be read bit by bit. */
static size_t unescape_nal(const uint8_t *in, size_t length, uint8_t *out, size_t capacity) {
   size_t written = 0;
   int zeros = 0;
   for (size_t i = 0; i < length && written < capacity; i++) {
      if (zeros >= 2 && in[i] == 3) {
         zeros = 0;
         continue;
      }
      zeros = in[i] ? 0 : zeros + 1;
      out[written++] = in[i];
   }
   return written;
}

/** The first Annex B NAL unit of a type, for sources whose parameter sets travel in-band. */
static const uint8_t *find_nal(const uint8_t *data, size_t length, int type, bool hevc, size_t *nal_length) {
   for (size_t i = 0; i + 3 < length; i++) {
      if (data[i] || data[i + 1] || data[i + 2] != 1) continue;
      size_t start = i + 3;
      int found = hevc ? (data[start] >> 1) & 0x3F : data[start] & 0x1F;
      if (found != type) continue;
      size_t end = start;
      while (end + 2 < length && !(data[end] == 0 && data[end + 1] == 0 && (data[end + 2] == 1 || data[end + 2] == 0))) end++;
      *nal_length = (end + 2 < length ? end : length) - start;
      return data + start;
   }
   return NULL;
}

static uint32_t reverse_bits(uint32_t value) {
   uint32_t result = 0;
   for (int i = 0; i < 32; i++) result |= ((value >> i) & 1u) << (31 - i);
   return result;
}

static void hevc_codec(const uint8_t *ptl, char *out, size_t size, const char *tag) {
   /* profile_tier_level: space(2) tier(1) profile(5), 32 compatibility flags, 48 constraint bits, level. */
   int space = ptl[0] >> 6, tier = (ptl[0] >> 5) & 1, profile = ptl[0] & 0x1F;
   uint32_t compatibility = (uint32_t)ptl[1] << 24 | (uint32_t)ptl[2] << 16 | (uint32_t)ptl[3] << 8 | ptl[4];
   int level = ptl[11];
   char constraints[32] = "";
   int last = 5;
   for (int i = 5; i < 11; i++)
      if (ptl[i]) last = i + 1;
   for (int i = 5; i < last; i++) {
      char part[5];
      snprintf(part, sizeof part, ".%X", ptl[i]);
      av_strlcat(constraints, part, sizeof constraints);
   }
   const char *spaces[] = {"", "A", "B", "C"};
   snprintf(out, size, "%s.%s%d.%X.%c%d%s", tag, spaces[space], profile, reverse_bits(compatibility), tier ? 'H' : 'L', level, constraints);
}

void webcodecs_codec(const AVStream *stream, char *out, size_t size) {
   const AVCodecParameters *p = stream->codecpar;
   const uint8_t *extra = p->extradata;
   size_t extra_size = (size_t)p->extradata_size;
   out[0] = 0;
   switch (p->codec_id) {
   case AV_CODEC_ID_H264: {
      if (extra_size >= 4 && extra[0] == 1) {
         snprintf(out, size, "avc1.%02X%02X%02X", extra[1], extra[2], extra[3]);
         return;
      }
      size_t length = 0;
      const uint8_t *sps = find_nal(extra, extra_size, 7, false, &length);
      if (sps && length >= 4) snprintf(out, size, "avc1.%02X%02X%02X", sps[1], sps[2], sps[3]);
      else if (p->profile > 0 && p->level > 0) snprintf(out, size, "avc1.%02X00%02X", p->profile & 0xFF, p->level);
      return;
   }
   case AV_CODEC_ID_HEVC: {
      if (extra_size >= 23 && extra[0] == 1) {
         hevc_codec(extra + 1, out, size, "hvc1");
         return;
      }
      size_t length = 0;
      const uint8_t *sps = find_nal(extra, extra_size, 33, true, &length);
      uint8_t clean[32];
      if (sps && length > 3 && unescape_nal(sps + 3, length - 3, clean, sizeof clean) >= 12) hevc_codec(clean, out, size, "hev1");
      return;
   }
   case AV_CODEC_ID_VP8: snprintf(out, size, "vp8"); return;
   case AV_CODEC_ID_VP9: {
      const AVPixFmtDescriptor *format = av_pix_fmt_desc_get((enum AVPixelFormat)p->format);
      int depth = format ? format->comp[0].depth : 8;
      int profile = p->profile >= 0 ? p->profile : depth > 8 ? 2 : 0;
      snprintf(out, size, "vp09.%02d.%02d.%02d", profile, p->level > 0 ? p->level : 41, depth);
      return;
   }
   case AV_CODEC_ID_AV1: {
      if (extra_size >= 4 && (extra[0] & 0x80)) {
         int profile = extra[1] >> 5, level = extra[1] & 0x1F, tier = extra[2] >> 7;
         int depth = (extra[2] & 0x40) ? ((extra[2] & 0x20) ? 12 : 10) : 8;
         snprintf(out, size, "av01.%d.%02d%c.%02d", profile, level, tier ? 'H' : 'M', depth);
         return;
      }
      const AVPixFmtDescriptor *format = av_pix_fmt_desc_get((enum AVPixelFormat)p->format);
      snprintf(out, size, "av01.%d.08M.%02d", p->profile > 0 ? p->profile : 0, format ? format->comp[0].depth : 8);
      return;
   }
   default: return;
   }
}

static size_t start_code(const uint8_t *data, size_t size, size_t from) {
   for (size_t at = from + 2; at < size; at++) {
      const uint8_t *one = memchr(data + at, 1, size - at);
      if (!one) break;
      at = (size_t)(one - data);
      if (!data[at - 1] && !data[at - 2]) return at - 2;
   }
   return size;
}

bool next_nal(const uint8_t *data, size_t size, size_t *at, const uint8_t **nal, size_t *length) {
   size_t start = start_code(data, size, *at) + 3;
   if (start > size) return false;
   size_t end = *at = start_code(data, size, start);
   while (end > start && !data[end - 1]) end--;
   *nal = data + start;
   *length = end - start;
   return true;
}
