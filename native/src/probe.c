#include <math.h>
#include <string.h>
#include <libavutil/channel_layout.h>
#include <libavutil/display.h>
#include <libavutil/hash.h>
#include <libavutil/mastering_display_metadata.h>
#include <libavutil/pixdesc.h>
#include "media.h"

static void tags(Str *out, const AVDictionary *dictionary) {
   js_begin_object(out);
   const AVDictionaryEntry *entry = NULL;
   while ((entry = av_dict_iterate(dictionary, entry))) {
      js_key(out, entry->key);
      js_string(out, entry->value);
   }
   js_end_object(out);
}

static const char *known(const char *name) { return name && strcmp(name, "unknown") && strcmp(name, "unspecified") ? name : ""; }

static const char *field_order(enum AVFieldOrder order) {
   switch (order) {
   case AV_FIELD_PROGRESSIVE: return "progressive";
   case AV_FIELD_TT: return "tt";
   case AV_FIELD_BB: return "bb";
   case AV_FIELD_TB: return "tb";
   case AV_FIELD_BT: return "bt";
   default: return "";
   }
}

static const char *media_type(enum AVMediaType type) {
   const char *name = av_get_media_type_string(type);
   return name ? name : "unknown";
}

/** Rotation as ffprobe reports it: the display matrix angle, rounded toward zero. */
static int rotation(const AVCodecParameters *parameters) {
   const AVPacketSideData *side = av_packet_side_data_get(parameters->coded_side_data, parameters->nb_coded_side_data, AV_PKT_DATA_DISPLAYMATRIX);
   if (!side || side->size < 9 * 4) return 0;
   double angle = av_display_rotation_get((const int32_t *)side->data);
   return isnan(angle) ? 0 : (int)angle;
}

typedef struct {
   char master[160];
   char cll[48];
   bool dynamic;
} Hdr;

static void mastering_text(const AVMasteringDisplayMetadata *m, char *out, size_t size) {
   if (!m->has_primaries || !m->has_luminance) return;
#define C(value) (long)lrint(av_q2d(value) * 50000)
#define L(value) (long)lrint(av_q2d(value) * 10000)
   snprintf(out, size, "G(%ld,%ld)B(%ld,%ld)R(%ld,%ld)WP(%ld,%ld)L(%ld,%ld)", C(m->display_primaries[1][0]), C(m->display_primaries[1][1]),
            C(m->display_primaries[2][0]), C(m->display_primaries[2][1]), C(m->display_primaries[0][0]), C(m->display_primaries[0][1]),
            C(m->white_point[0]), C(m->white_point[1]), L(m->max_luminance), L(m->min_luminance));
#undef C
#undef L
}

static void stream_hdr(const AVCodecParameters *p, Hdr *hdr) {
   const AVPacketSideData *side = av_packet_side_data_get(p->coded_side_data, p->nb_coded_side_data, AV_PKT_DATA_MASTERING_DISPLAY_METADATA);
   if (side) mastering_text((const AVMasteringDisplayMetadata *)side->data, hdr->master, sizeof hdr->master);
   side = av_packet_side_data_get(p->coded_side_data, p->nb_coded_side_data, AV_PKT_DATA_CONTENT_LIGHT_LEVEL);
   if (side) {
      const AVContentLightMetadata *light = (const AVContentLightMetadata *)side->data;
      snprintf(hdr->cll, sizeof hdr->cll, "%u,%u", light->MaxCLL, light->MaxFALL);
   }
   hdr->dynamic = av_packet_side_data_get(p->coded_side_data, p->nb_coded_side_data, AV_PKT_DATA_DOVI_CONF) != NULL;
}

/** Some demuxers only expose HDR descriptors on decoded frames, so wide-gamut sources decode their first frame. */
static void first_frame_color(Request *request, AVFormatContext *format, int index, AVCodecParameters *target, Hdr *hdr) {
   int error = 0;
   AVCodecContext *decoder = open_decoder(format->streams[index], 1, &error);
   if (!decoder) return;
   AVPacket *packet = av_packet_alloc();
   AVFrame *frame = av_frame_alloc();
   bool done = false;
   for (int reads = 0; !done && reads < 600 && !request_cancelled(request); reads++) {
      int code = read_packet(format, packet);
      if (code < 0) {
         avcodec_send_packet(decoder, NULL);
      } else if (packet->stream_index != index) {
         av_packet_unref(packet);
         continue;
      } else {
         avcodec_send_packet(decoder, packet);
         av_packet_unref(packet);
      }
      while (avcodec_receive_frame(decoder, frame) >= 0) {
         if (target->color_trc == AVCOL_TRC_UNSPECIFIED) target->color_trc = frame->color_trc;
         if (target->color_primaries == AVCOL_PRI_UNSPECIFIED) target->color_primaries = frame->color_primaries;
         if (target->color_space == AVCOL_SPC_UNSPECIFIED) target->color_space = frame->colorspace;
         if (target->color_range == AVCOL_RANGE_UNSPECIFIED) target->color_range = frame->color_range;
         const AVFrameSideData *side = av_frame_get_side_data(frame, AV_FRAME_DATA_MASTERING_DISPLAY_METADATA);
         if (side && !hdr->master[0]) mastering_text((const AVMasteringDisplayMetadata *)side->data, hdr->master, sizeof hdr->master);
         side = av_frame_get_side_data(frame, AV_FRAME_DATA_CONTENT_LIGHT_LEVEL);
         if (side && !hdr->cll[0]) {
            const AVContentLightMetadata *light = (const AVContentLightMetadata *)side->data;
            snprintf(hdr->cll, sizeof hdr->cll, "%u,%u", light->MaxCLL, light->MaxFALL);
         }
         if (av_frame_get_side_data(frame, AV_FRAME_DATA_DYNAMIC_HDR_PLUS) || av_frame_get_side_data(frame, AV_FRAME_DATA_DOVI_METADATA) ||
             av_frame_get_side_data(frame, AV_FRAME_DATA_DYNAMIC_HDR_VIVID) || av_frame_get_side_data(frame, AV_FRAME_DATA_DOVI_RPU_BUFFER))
            hdr->dynamic = true;
         done = true;
         av_frame_unref(frame);
      }
      if (code < 0) break;
   }
   av_frame_free(&frame);
   av_packet_free(&packet);
   avcodec_free_context(&decoder);
}

static bool wide_gamut(const AVCodecParameters *p) {
   const AVPixFmtDescriptor *format = av_pix_fmt_desc_get((enum AVPixelFormat)p->format);
   return p->color_trc == AVCOL_TRC_SMPTE2084 || p->color_trc == AVCOL_TRC_ARIB_STD_B67 || p->color_primaries == AVCOL_PRI_BT2020 ||
          p->color_space == AVCOL_SPC_BT2020_NCL || p->color_space == AVCOL_SPC_BT2020_CL || (format && format->comp[0].depth > 8);
}

static void sha256_hex(const uint8_t *data, int size, char out[65]) {
   struct AVHashContext *hash = NULL;
   out[0] = 0;
   if (av_hash_alloc(&hash, "SHA256") < 0) return;
   av_hash_init(hash);
   av_hash_update(hash, data, (size_t)size);
   av_hash_final_hex(hash, (uint8_t *)out, 65);
   av_hash_freep(&hash);
}

/** Container length from packets, for streaming WebM and unfinished recordings without a header duration. */
static int64_t scanned_duration(Request *request, AVFormatContext *format) {
   AVPacket *packet = av_packet_alloc();
   int64_t end = AV_NOPTS_VALUE;
   while (!request_cancelled(request) && read_packet(format, packet) >= 0) {
      const AVStream *stream = format->streams[packet->stream_index];
      int64_t time = packet->pts != AV_NOPTS_VALUE ? packet->pts : packet->dts;
      if (time != AV_NOPTS_VALUE) {
         int64_t finish = av_rescale_q(time + (packet->duration > 0 ? packet->duration : 0), stream->time_base, AV_TIME_BASE_Q);
         if (end == AV_NOPTS_VALUE || finish > end) end = finish;
      }
      av_packet_unref(packet);
   }
   av_packet_free(&packet);
   int64_t start = known_time(format->start_time);
   return end == AV_NOPTS_VALUE ? 0 : end - start;
}

/** Where a cut-off MP4 runs out. Its header lists every sample, so the first one past the end of the file tells. */
static int64_t missing_from(AVFormatContext *format, int video) {
   int64_t size = format->pb ? avio_size(format->pb) : -1, missing = AV_NOPTS_VALUE;
   if (size <= 0 || !strstr(format->iformat->name, "mp4")) return missing;
   for (int i = 0; i < (int)format->nb_streams; i++) {
      AVStream *stream = format->streams[i];
      if (i != video && stream->codecpar->codec_type != AVMEDIA_TYPE_AUDIO) continue;
      for (int j = 0; j < avformat_index_get_entries_count(stream); j++) {
         const AVIndexEntry *entry = avformat_index_get_entry(stream, j);
         if (entry->pos + entry->size <= size) continue;
         int64_t time = av_rescale_q(entry->timestamp, stream->time_base, AV_TIME_BASE_Q) - known_time(format->start_time);
         if (missing == AV_NOPTS_VALUE || time < missing) missing = FFMAX(time, 0);
         break;
      }
   }
   return missing;
}

void op_probe(Request *request) {
   const char *path = json_string(request->args, "path");
   if (!path) return send_error(request, "Missing path");
   pthread_t thread;
   void *header = NULL;
   bool ahead = !pthread_create(&thread, NULL, read_header, (void *)path);
   AVFormatContext *format = open_source(request, path);
   int video = format ? primary_video_index(format) : -1;
   if (ahead) pthread_join(thread, &header);
   int64_t frames_end = keep_header(path, video, header);
   if (!format) return;
   Hdr hdr = {0};
   if (video >= 0) {
      AVCodecParameters *p = format->streams[video]->codecpar;
      stream_hdr(p, &hdr);
      if (wide_gamut(p)) {
         first_frame_color(request, format, video, p, &hdr);
         avformat_seek_file(format, -1, INT64_MIN, 0, INT64_MAX, 0);
      }
   }
   int64_t duration = format->duration;
   if (duration == AV_NOPTS_VALUE || duration <= 0) {
      avformat_seek_file(format, -1, INT64_MIN, 0, INT64_MAX, 0);
      duration = scanned_duration(request, format);
   } else if (known_time(format->start_time) > 0 && strstr(format->iformat->name, "matroska")) {
      /* When the clock starts late, FFmpeg writes where it ends as the duration and mkvmerge how far it runs. The last packets tell. */
      int64_t past = format->start_time + duration;
      avformat_seek_file(format, -1, INT64_MIN, past, past, 0);
      int64_t scanned = scanned_duration(request, format);
      if (scanned > 0) duration = scanned;
   }
   /* libav adds up the lengths of the frames in decode order, which falls short of the last ones shown when a trim left out others. */
   if (duration > 0 && frames_end != AV_NOPTS_VALUE && format->streams[video]->codecpar->video_delay > 0)
      duration = FFMAX(duration, av_rescale_q(frames_end, format->streams[video]->time_base, AV_TIME_BASE_Q) - known_time(format->start_time));
   if (request_cancelled(request)) {
      avformat_close_input(&format);
      return send_error(request, "Cancelled");
   }
   int64_t missing = missing_from(format, video), stated = duration;
   bool cut_short = missing != AV_NOPTS_VALUE && missing < duration;
   if (cut_short) duration = missing;
   Str out;
   str_init(&out);
   js_begin_object(&out);
   js_key(&out, "format");
   js_string(&out, format->iformat->name);
   if (cut_short) {
      js_key(&out, "statedDuration");
      js_number(&out, (double)stated / AV_TIME_BASE);
   }
   js_key(&out, "duration");
   js_number(&out, duration > 0 ? (double)duration / AV_TIME_BASE : 0);
   js_key(&out, "startTime");
   js_number(&out, format->start_time == AV_NOPTS_VALUE ? 0 : (double)format->start_time / AV_TIME_BASE);
   js_key(&out, "primaryVideo");
   js_int(&out, video);
   js_key(&out, "tags");
   tags(&out, format->metadata);
   js_key(&out, "chapters");
   js_begin_array(&out);
   for (unsigned i = 0; i < format->nb_chapters; i++) {
      const AVChapter *chapter = format->chapters[i];
      js_begin_object(&out);
      js_key(&out, "start");
      js_number(&out, ticks_seconds(chapter->start, chapter->time_base));
      js_key(&out, "end");
      js_number(&out, ticks_seconds(chapter->end, chapter->time_base));
      js_key(&out, "tags");
      tags(&out, chapter->metadata);
      js_end_object(&out);
   }
   js_end_array(&out);
   js_key(&out, "streams");
   js_begin_array(&out);
   for (unsigned i = 0; i < format->nb_streams; i++) {
      const AVStream *stream = format->streams[i];
      const AVCodecParameters *p = stream->codecpar;
      js_begin_object(&out);
      js_key(&out, "index");
      js_int(&out, i);
      js_key(&out, "type");
      js_string(&out, media_type(p->codec_type));
      js_key(&out, "codec");
      js_string(&out, p->codec_id == AV_CODEC_ID_NONE ? "unknown" : avcodec_get_name(p->codec_id));
      char tag[AV_FOURCC_MAX_STRING_SIZE] = {0};
      av_fourcc_make_string(tag, p->codec_tag);
      js_key(&out, "codecTag");
      js_string(&out, tag);
      const char *profile = avcodec_profile_name(p->codec_id, p->profile);
      js_key(&out, "profile");
      js_string(&out, profile ? profile : "");
      js_key(&out, "timeBase");
      js_begin_array(&out);
      js_int(&out, stream->time_base.num);
      js_int(&out, stream->time_base.den);
      js_end_array(&out);
      js_key(&out, "startTime");
      js_number(&out, stream->start_time == AV_NOPTS_VALUE ? NAN : ticks_seconds(stream->start_time, stream->time_base));
      js_key(&out, "startPts");
      if (stream->start_time == AV_NOPTS_VALUE) js_null(&out);
      else js_int(&out, stream->start_time);
      js_key(&out, "duration");
      js_number(&out, stream->duration == AV_NOPTS_VALUE ? NAN : ticks_seconds(stream->duration, stream->time_base));
      js_key(&out, "tags");
      tags(&out, stream->metadata);
      js_key(&out, "disposition");
      js_begin_object(&out);
      for (int bit = 0; bit < 32; bit++) {
         const char *name = av_disposition_to_string(1 << bit);
         if (!name) continue;
         js_key(&out, name);
         js_int(&out, (stream->disposition >> bit) & 1);
      }
      js_end_object(&out);
      if (p->codec_type == AVMEDIA_TYPE_VIDEO) {
         const char *pixel = av_get_pix_fmt_name((enum AVPixelFormat)p->format);
         js_key(&out, "width");
         js_int(&out, p->width);
         js_key(&out, "height");
         js_int(&out, p->height);
         js_key(&out, "pixelFormat");
         js_string(&out, pixel ? pixel : "");
         js_key(&out, "sampleAspectRatio");
         /* The container's ratio wins over the bitstream's, as players and ffprobe apply it. */
         AVRational sar = av_guess_sample_aspect_ratio(format, (AVStream *)stream, NULL);
         if (sar.num) {
            char ratio[48];
            snprintf(ratio, sizeof ratio, "%d:%d", sar.num, sar.den);
            js_string(&out, ratio);
         } else js_string(&out, "");
         js_key(&out, "frameRate");
         js_number(&out, stream->avg_frame_rate.den && stream->avg_frame_rate.num ? av_q2d(stream->avg_frame_rate)
                         : stream->r_frame_rate.den                               ? av_q2d(stream->r_frame_rate)
                                                                                  : 0);
         js_key(&out, "colorTransfer");
         js_string(&out, known(av_color_transfer_name(p->color_trc)));
         js_key(&out, "colorPrimaries");
         js_string(&out, known(av_color_primaries_name(p->color_primaries)));
         js_key(&out, "colorSpace");
         js_string(&out, known(av_color_space_name(p->color_space)));
         js_key(&out, "colorRange");
         js_string(&out, known(av_color_range_name(p->color_range)));
         js_key(&out, "chromaLocation");
         js_string(&out, known(av_chroma_location_name(p->chroma_location)));
         js_key(&out, "fieldOrder");
         js_string(&out, field_order(p->field_order));
         js_key(&out, "rotation");
         js_int(&out, rotation(p));
         js_key(&out, "videoDelay");
         js_int(&out, p->video_delay);
         Hdr own = {0};
         if ((int)i == video) own = hdr;
         else stream_hdr(p, &own);
         js_key(&out, "masterDisplay");
         js_string(&out, own.master);
         js_key(&out, "maxCll");
         js_string(&out, own.cll);
         js_key(&out, "dynamicHdr");
         js_bool(&out, own.dynamic);
         char codec[64];
         webcodecs_codec(stream, codec, sizeof codec);
         js_key(&out, "webCodec");
         js_string(&out, codec);
         if (codec[0] && p->extradata_size > 0 && p->extradata[0] == 1 && p->codec_id != AV_CODEC_ID_AV1) {
            js_key(&out, "description");
            js_base64(&out, p->extradata, (size_t)p->extradata_size);
         }
      } else if (p->codec_type == AVMEDIA_TYPE_AUDIO) {
         char layout[128] = "";
         if (p->ch_layout.order != AV_CHANNEL_ORDER_UNSPEC) av_channel_layout_describe(&p->ch_layout, layout, sizeof layout);
         else if (p->ch_layout.nb_channels == 1) strcpy(layout, "mono");
         else if (p->ch_layout.nb_channels == 2) strcpy(layout, "stereo");
         js_key(&out, "sampleRate");
         js_int(&out, p->sample_rate);
         js_key(&out, "channels");
         js_int(&out, p->ch_layout.nb_channels);
         js_key(&out, "channelLayout");
         js_string(&out, layout);
         js_key(&out, "frameSize");
         js_int(&out, p->frame_size);
         js_key(&out, "initialPadding");
         js_int(&out, p->initial_padding);
      } else if (p->codec_type == AVMEDIA_TYPE_ATTACHMENT && p->extradata_size > 0) {
         char hash[65];
         sha256_hex(p->extradata, p->extradata_size, hash);
         js_key(&out, "extradataHash");
         js_string(&out, hash);
      }
      js_end_object(&out);
   }
   js_end_array(&out);
   js_end_object(&out);
   avformat_close_input(&format);
   send_result(request, &out);
   str_free(&out);
}
