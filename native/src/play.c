#include <stdlib.h>
#include <string.h>
#include <libavfilter/buffersink.h>
#include <libavfilter/buffersrc.h>
#include <libavutil/opt.h>
#include "decode.h"

/*
 * Packets for the editor's WebCodecs decoder, in decode order from the keyframe at or before `from`.
 * Sources the browser cannot decode as they are are decoded here and sent as fast H.264 instead.
 */

typedef struct {
   Request *request;
   Str meta;
   Str data;
   int count;
   int64_t sent;
   const char *codec;
   Str config;
} Batch;

static void batch_begin(Batch *batch) {
   str_free(&batch->meta);
   str_free(&batch->data);
   str_init(&batch->meta);
   str_init(&batch->data);
   batch->count = 0;
}

static bool batch_flush(Batch *batch) {
   if (!batch->count && !batch->config.length) return true;
   Str json;
   str_init(&json);
   str_append(&json, "{", 1);
   if (batch->config.length) {
      str_printf(&json, "\"config\":%.*s,", (int)batch->config.length, batch->config.data);
      str_free(&batch->config);
      str_init(&batch->config);
   }
   str_printf(&json, "\"packets\":[%.*s]}", (int)batch->meta.length, batch->meta.data ? batch->meta.data : "");
   bool sent = send_chunk(batch->request, &json, batch->data.data, batch->data.length);
   str_free(&json);
   batch->sent += batch->count;
   batch_begin(batch);
   return sent;
}

/** Adds one packet; the first few go out alone so a seek shows its frame as soon as it decodes. */
static bool batch_add(Batch *batch, const AVPacket *packet, int64_t pts) {
   str_printf(&batch->meta, "%s[%lld,%lld,%d,%d]", batch->count ? "," : "", (long long)pts, (long long)packet->duration,
              (packet->flags & AV_PKT_FLAG_KEY) ? 1 : 0, packet->size);
   str_append(&batch->data, (const char *)packet->data, (size_t)packet->size);
   batch->count++;
   if (batch->sent + batch->count <= 8 || batch->data.length >= 256 * 1024 || batch->count >= 24) return batch_flush(batch);
   return true;
}

static void seek_before(AVFormatContext *format, int index, int64_t from) {
   AVStream *stream = format->streams[index];
   int64_t start = stream->start_time == AV_NOPTS_VALUE ? 0 : stream->start_time;
   if (from <= start) seek_start(format, index);
   else av_seek_frame(format, index, from, AVSEEK_FLAG_BACKWARD);
}

/** Packets exactly as stored. The first packet sent is the keyframe at or before `from`. */
static void play_copy(Request *request, AVFormatContext *format, int index, int64_t from, int64_t to) {
   AVStream *stream = format->streams[index];
   int64_t second = av_rescale_q(1, (AVRational){1, 1}, stream->time_base);
   Batch batch = {.request = request};
   batch_begin(&batch);
   str_init(&batch.config);
   AVPacket *packet = av_packet_alloc();
   for (int64_t back = 0;; back = back ? back * 4 : second) {
      seek_before(format, index, from - back);
      bool at_start = from - back <= (stream->start_time == AV_NOPTS_VALUE ? 0 : stream->start_time);
      bool started = false, retry = false;
      while (!request_cancelled(request) && av_read_frame(format, packet) >= 0) {
         if (packet->stream_index != index) {
            av_packet_unref(packet);
            continue;
         }
         int64_t pts = packet->pts != AV_NOPTS_VALUE ? packet->pts : packet->dts;
         if (!started) {
            if (!(packet->flags & AV_PKT_FLAG_KEY) || pts == AV_NOPTS_VALUE) {
               av_packet_unref(packet);
               continue;
            }
            /* A seek in an unindexed stream can land after the target: read again from further back. */
            if (pts > from && !at_start) {
               retry = true;
               av_packet_unref(packet);
               break;
            }
            started = true;
         }
         if (to != AV_NOPTS_VALUE && packet->dts != AV_NOPTS_VALUE && packet->dts > to + second) {
            av_packet_unref(packet);
            break;
         }
         bool ok = batch_add(&batch, packet, pts);
         av_packet_unref(packet);
         if (!ok) break;
      }
      if (!retry) break;
   }
   av_packet_free(&packet);
   batch_flush(&batch);
   str_free(&batch.meta);
   str_free(&batch.data);
   str_free(&batch.config);
}

/** H.264 codec string from the first SPS in an Annex B packet. */
static bool avc_codec(const AVPacket *packet, char *out, size_t size) {
   for (int i = 0; i + 7 < packet->size; i++)
      if (packet->data[i] == 0 && packet->data[i + 1] == 0 && packet->data[i + 2] == 1 && (packet->data[i + 3] & 0x1F) == 7) {
         snprintf(out, size, "avc1.%02X%02X%02X", packet->data[i + 4], packet->data[i + 5], packet->data[i + 6]);
         return true;
      }
   return false;
}

typedef struct {
   Request *request;
   AVStream *stream;
   const AVCodecContext *decoder;
   int max_height;
   VideoGraph graph;
   AVFrame *filtered;
   AVCodecContext *encoder;
   AVPacket *out;
   Batch *batch;
   bool configured;
   /** Source time of a picture encoded on its own. Those arrive in any order, so the encoder counts them instead. */
   int64_t stamp;
   int64_t count;
} Preview;

static bool drain_preview(Preview *preview) {
   while (avcodec_receive_packet(preview->encoder, preview->out) >= 0) {
      if (!preview->configured) {
         char codec[32];
         if (!avc_codec(preview->out, codec, sizeof codec)) snprintf(codec, sizeof codec, "avc1.640028");
         str_printf(&preview->batch->config, "{\"codec\":\"%s\",\"width\":%d,\"height\":%d}", codec, preview->encoder->width, preview->encoder->height);
         preview->configured = true;
      }
      bool ok = batch_add(preview->batch, preview->out, preview->stamp != AV_NOPTS_VALUE ? preview->stamp : preview->out->pts);
      av_packet_unref(preview->out);
      if (!ok) return false;
   }
   return true;
}

static bool open_encoder(Preview *preview, const AVFrame *frame) {
   const AVCodec *codec = avcodec_find_encoder_by_name("libx264");
   if (!codec) {
      send_error(preview->request, "The preview encoder is missing.");
      return false;
   }
   AVCodecContext *encoder = avcodec_alloc_context3(codec);
   encoder->width = frame->width;
   encoder->height = frame->height;
   encoder->pix_fmt = AV_PIX_FMT_YUV420P;
   encoder->time_base = av_buffersink_get_time_base(preview->graph.sink);
   encoder->framerate = preview->stream->avg_frame_rate;
   encoder->sample_aspect_ratio = frame->sample_aspect_ratio;
   encoder->max_b_frames = 0;
   encoder->gop_size = 60;
   encoder->thread_count = 0;
   AVDictionary *options = NULL;
   av_dict_set(&options, "preset", "ultrafast", 0);
   av_dict_set(&options, "tune", "zerolatency", 0);
   av_dict_set(&options, "crf", "20", 0);
   av_dict_set(&options, "forced-idr", "1", 0);
   int code = avcodec_open2(encoder, codec, &options);
   av_dict_free(&options);
   if (code < 0) {
      avcodec_free_context(&encoder);
      send_av_error(preview->request, code, "Could not start the preview");
      return false;
   }
   preview->encoder = encoder;
   return true;
}

static bool encode_filtered(Preview *preview) {
   bool alone = preview->stamp != AV_NOPTS_VALUE;
   while (av_buffersink_get_frame(preview->graph.sink, preview->filtered) >= 0) {
      bool ok = preview->encoder || open_encoder(preview, preview->filtered);
      preview->filtered->pict_type = alone ? AV_PICTURE_TYPE_I : AV_PICTURE_TYPE_NONE;
      if (alone) preview->filtered->pts = preview->count++;
      if (ok && avcodec_send_frame(preview->encoder, preview->filtered) >= 0) ok = drain_preview(preview);
      av_frame_unref(preview->filtered);
      if (!ok) return false;
   }
   return true;
}

/** Filters and encodes one decoded picture. */
static bool preview_frame(Preview *preview, AVFrame *frame) {
   const AVCodecParameters *p = preview->stream->codecpar;
   if (!preview->graph.graph) {
      bool interlaced = p->field_order != AV_FIELD_UNKNOWN && p->field_order != AV_FIELD_PROGRESSIVE;
      char tonemap[512], chain[1024];
      tonemap_filters(p, "yuv420p", tonemap, sizeof tonemap);
      int height = frame->height > preview->max_height ? preview->max_height : frame->height;
      snprintf(chain, sizeof chain, "%s%sscale=-2:%d:flags=bilinear,format=yuv420p", interlaced ? "bwdif=send_field:auto," : "", tonemap, height & ~1);
      if (!video_graph_open(&preview->graph, preview->request, preview->stream, preview->decoder, chain)) return false;
   }
   frame->pts = frame_time(frame);
   if (av_buffersrc_add_frame(preview->graph.source, frame) < 0) return true;
   return encode_filtered(preview);
}

/**
 * Decodes from the keyframe before `from` and encodes from the picture on screen at `from` as
 * low-latency H.264, upright pixels left to the renderer. HDR is tone mapped and interlaced video
 * deinterlaced, so the preview looks the way the export will on an SDR screen.
 */
static void play_encode(Request *request, const char *path, int index, int64_t from, int64_t to, int max_height) {
   FrameReader reader;
   if (!reader_open(&reader, request, path, index, 0)) return;
   reader_seek(&reader, from);
   Batch batch = {.request = request};
   batch_begin(&batch);
   str_init(&batch.config);
   Preview preview = {
      .request = request, .stream = reader.stream, .decoder = reader.decoder, .max_height = max_height, .filtered = av_frame_alloc(), .out = av_packet_alloc(), .batch = &batch, .stamp = AV_NOPTS_VALUE};
   int64_t second = av_rescale_q(1, (AVRational){1, 1}, reader.stream->time_base);
   /* Pictures before `from` are only decoded. The last of them is on screen at `from` unless one starts exactly there. */
   AVFrame *held = av_frame_alloc();
   bool holding = false;
   bool ok = true;
   AVFrame *frame;
   while (ok && (frame = reader_next(&reader))) {
      int64_t time = frame_time(frame);
      if (to != AV_NOPTS_VALUE && time != AV_NOPTS_VALUE && time > to + second) break;
      if (time != AV_NOPTS_VALUE && time < from) {
         av_frame_unref(held);
         av_frame_ref(held, frame);
         holding = true;
         continue;
      }
      if (holding && time != from) ok = preview_frame(&preview, held);
      holding = false;
      if (ok) ok = preview_frame(&preview, frame);
   }
   if (ok && holding) ok = preview_frame(&preview, held);
   if (ok && preview.encoder) {
      avcodec_send_frame(preview.encoder, NULL);
      drain_preview(&preview);
   }
   batch_flush(&batch);
   av_frame_free(&held);
   av_frame_free(&preview.filtered);
   av_packet_free(&preview.out);
   avcodec_free_context(&preview.encoder);
   video_graph_close(&preview.graph);
   reader_close(&reader);
   str_free(&batch.meta);
   str_free(&batch.data);
   str_free(&batch.config);
}

void op_play(Request *request) {
   const Json *args = request->args;
   const char *path = json_string(args, "path");
   if (!path) return send_error(request, "Missing path");
   int64_t from = json_int(args, "from", INT64_MIN);
   int64_t to = json_get(args, "to") ? json_int(args, "to", 0) : AV_NOPTS_VALUE;
   const char *mode = json_string(args, "mode");
   if (mode && !strcmp(mode, "encode")) play_encode(request, path, (int)json_int(args, "stream", -1), from, to, (int)json_int(args, "maxHeight", 1080));
   else {
      AVFormatContext *format = open_packets(request, path);
      if (!format) return;
      int index = (int)json_int(args, "stream", primary_video_index(format));
      if (index < 0 || index >= (int)format->nb_streams) {
         avformat_close_input(&format);
         return send_error(request, "Video track not found");
      }
      for (unsigned i = 0; i < format->nb_streams; i++) format->streams[i]->discard = (int)i == index ? AVDISCARD_DEFAULT : AVDISCARD_ALL;
      play_copy(request, format, index, from, to);
      avformat_close_input(&format);
   }
   if (request_cancelled(request)) return send_error(request, "Cancelled");
   Str done;
   str_init(&done);
   str_append(&done, "{}", 2);
   send_result(request, &done);
   str_free(&done);
}

/** Finds the stored keyframe at or before `time`. False when there is none to read. */
static bool read_keyframe(Request *request, AVFormatContext *format, int index, int64_t time, AVPacket *packet, AVPacket *held) {
   AVStream *stream = format->streams[index];
   int64_t second = av_rescale_q(1, (AVRational){1, 1}, stream->time_base);
   int64_t start = stream->start_time == AV_NOPTS_VALUE ? 0 : stream->start_time;
   for (int64_t back = 0;; back = back ? back * 4 : second) {
      bool at_start = time - back <= start, found = false;
      seek_before(format, index, time - back);
      while (!request_cancelled(request) && av_read_frame(format, packet) >= 0) {
         int64_t pts = packet->pts != AV_NOPTS_VALUE ? packet->pts : packet->dts;
         if (packet->stream_index != index || !(packet->flags & AV_PKT_FLAG_KEY) || pts == AV_NOPTS_VALUE) {
            av_packet_unref(packet);
            continue;
         }
         bool late = pts > time;
         if (late && (found || !at_start)) {
            av_packet_unref(packet);
            break;
         }
         packet->pts = pts;
         av_packet_unref(held);
         av_packet_move_ref(held, packet);
         found = true;
         if (late || !back) break;
      }
      /* A seek in an unindexed stream can land after the target: read again from further back. */
      if (found || at_start || request_cancelled(request)) return found;
   }
}

/** The stored keyframe at or before each wanted time. */
static void skim_copy(Request *request, const char *path, int index, const Json *times, Batch *batch) {
   AVFormatContext *format = open_packets(request, path);
   if (!format) return;
   if (index < 0) index = primary_video_index(format);
   if (index < 0 || index >= (int)format->nb_streams) {
      avformat_close_input(&format);
      return send_error(request, "Video track not found");
   }
   for (unsigned i = 0; i < format->nb_streams; i++) format->streams[i]->discard = (int)i == index ? AVDISCARD_DEFAULT : AVDISCARD_ALL;
   AVPacket *packet = av_packet_alloc(), *held = av_packet_alloc();
   int64_t last = AV_NOPTS_VALUE;
   bool ok = true;
   for (const Json *time = times->child; ok && time && !request_cancelled(request); time = time->next) {
      if (!read_keyframe(request, format, index, (int64_t)time->number, packet, held)) continue;
      if (held->pts != last) ok = batch_add(batch, held, held->pts) && batch_flush(batch);
      last = held->pts;
      av_packet_unref(held);
   }
   av_packet_free(&packet);
   av_packet_free(&held);
   avformat_close_input(&format);
}

/** Pictures the browser cannot decode as stored, each sent as its own H.264 keyframe stamped with its source time. */
static void skim_encode(Request *request, const char *path, int index, const Json *times, bool exact, int max_height, Batch *batch) {
   FrameReader reader;
   if (!reader_open(&reader, request, path, index, 0)) return;
   if (!exact) reader.decoder->skip_frame = AVDISCARD_NONKEY;
   const AVCodecParameters *p = reader.stream->codecpar;
   Preview preview = {.request = request, .stream = reader.stream, .decoder = reader.decoder, .filtered = av_frame_alloc(), .out = av_packet_alloc(), .batch = batch};
   bool interlaced = p->field_order != AV_FIELD_UNKNOWN && p->field_order != AV_FIELD_PROGRESSIVE;
   char tonemap[512], scale[64], chain[1200];
   tonemap_filters(p, "yuv420p", tonemap, sizeof tonemap);
   int height = p->height > max_height ? max_height : p->height;
   snprintf(scale, sizeof scale, "scale=-2:%d:flags=bilinear,", height & ~1);
   /* Small pictures shrink before the costly tone mapping. An exact one is processed in the player's order, so both match. */
   snprintf(chain, sizeof chain, "%s%s%sformat=yuv420p", interlaced ? "bwdif=send_frame:auto," : "", exact ? tonemap : scale, exact ? scale : tonemap);
   bool ok = true;
   for (const Json *time = times->child; ok && time && !request_cancelled(request); time = time->next) {
      AVFrame *frame;
      if (exact) frame = reader_frame_at(&reader, (int64_t)time->number);
      else {
         reader_seek(&reader, (int64_t)time->number);
         AVFrame *next = reader_next(&reader);
         frame = next && frame_time(next) <= (int64_t)time->number ? av_frame_clone(next) : reader_frame_at(&reader, (int64_t)time->number);
      }
      if (!frame) continue;
      frame->pts = preview.stamp = frame_time(frame);
      ok = video_graph_open(&preview.graph, request, preview.stream, preview.decoder, chain);
      if (ok && av_buffersrc_add_frame(preview.graph.source, frame) >= 0 && av_buffersrc_add_frame(preview.graph.source, NULL) >= 0)
         ok = encode_filtered(&preview) && batch_flush(batch);
      video_graph_close(&preview.graph);
      av_frame_free(&frame);
   }
   av_frame_free(&preview.filtered);
   av_packet_free(&preview.out);
   avcodec_free_context(&preview.encoder);
   reader_close(&reader);
}

/**
 * Single pictures across the timeline, in the order asked for, as chunks like op_play's. Each packet decodes alone.
 * Copy mode sends the keyframe at or before each time. Encode mode does too, or the exact picture with `exact`.
 */
void op_skim(Request *request) {
   const Json *args = request->args;
   const char *path = json_string(args, "path");
   const char *mode = json_string(args, "mode");
   const Json *times = json_get(args, "times");
   if (!path || !times) return send_error(request, "Missing path or times");
   int index = (int)json_int(args, "stream", -1);
   Batch batch = {.request = request};
   batch_begin(&batch);
   str_init(&batch.config);
   if (mode && !strcmp(mode, "encode")) skim_encode(request, path, index, times, json_bool(args, "exact", false), (int)json_int(args, "maxHeight", 1080), &batch);
   else skim_copy(request, path, index, times, &batch);
   batch_flush(&batch);
   str_free(&batch.meta);
   str_free(&batch.data);
   str_free(&batch.config);
   if (request_cancelled(request)) return send_error(request, "Cancelled");
   Str done;
   str_init(&done);
   str_append(&done, "{}", 2);
   send_result(request, &done);
   str_free(&done);
}
