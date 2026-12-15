#include <math.h>
#include <stdlib.h>
#include <string.h>
#include <libavutil/audio_fifo.h>
#include <libavutil/channel_layout.h>
#include <libavutil/opt.h>
#include <libavutil/pixdesc.h>
#include <libswscale/swscale.h>
#include "decode.h"

/*
 * One-pass export. Every output is written by a single muxer: copied packets pass through untouched,
 * and only the frames between a cut and the nearest keyframe are decoded and encoded again.
 */

typedef struct {
   AVPacket **items;
   size_t head, count, capacity;
} Queue;

static void queue_push(Queue *queue, AVPacket *packet) {
   if (queue->count == queue->capacity) {
      size_t capacity = queue->capacity ? queue->capacity * 2 : 64;
      AVPacket **items = malloc(capacity * sizeof *items);
      if (!items) abort();
      for (size_t i = 0; i < queue->count; i++) items[i] = queue->items[(queue->head + i) % queue->capacity];
      free(queue->items);
      queue->items = items;
      queue->head = 0;
      queue->capacity = capacity;
   }
   queue->items[(queue->head + queue->count++) % queue->capacity] = packet;
}

static AVPacket *queue_pop(Queue *queue) {
   if (!queue->count) return NULL;
   AVPacket *packet = queue->items[queue->head];
   queue->head = (queue->head + 1) % queue->capacity;
   queue->count--;
   return packet;
}

static void queue_clear(Queue *queue) {
   AVPacket *packet;
   while ((packet = queue_pop(queue))) av_packet_free(&packet);
   free(queue->items);
   memset(queue, 0, sizeof *queue);
}

/* ---- Output ---- */

typedef struct Export Export;

/**
 * Rebuilds video decode timestamps for the joined stream: the i-th packet in decode order gets the i-th
 * smallest presentation time minus the source's reorder delay. Copied and encoded parts then share one
 * monotonic clock while every presentation time stays exactly as cut.
 */
typedef struct {
   Queue pending;
   int64_t heap[256];
   int heap_count;
   int64_t delay;
   int64_t last_dts;
   bool started;
} Retimer;

static void heap_push(Retimer *r, int64_t value) {
   int i = r->heap_count++;
   r->heap[i] = value;
   while (i > 0 && r->heap[(i - 1) / 2] > r->heap[i]) {
      int64_t swap = r->heap[i];
      r->heap[i] = r->heap[(i - 1) / 2];
      r->heap[(i - 1) / 2] = swap;
      i = (i - 1) / 2;
   }
}

static int64_t heap_pop(Retimer *r) {
   int64_t top = r->heap[0];
   r->heap[0] = r->heap[--r->heap_count];
   for (int i = 0;;) {
      int left = 2 * i + 1, right = left + 1, smallest = i;
      if (left < r->heap_count && r->heap[left] < r->heap[smallest]) smallest = left;
      if (right < r->heap_count && r->heap[right] < r->heap[smallest]) smallest = right;
      if (smallest == i) break;
      int64_t swap = r->heap[i];
      r->heap[i] = r->heap[smallest];
      r->heap[smallest] = swap;
      i = smallest;
   }
   return top;
}

typedef struct {
   int source;
   int output;
   bool encode;
   AVCodecContext *decoder;
   AVCodecContext *encoder;
   AVAudioFifo *fifo;
   int64_t written;
   AVRational base;
} AudioTrack;

typedef struct {
   int source;
   int output;
   bool convert;
   bool bitmap;
   AVCodecContext *decoder;
   AVCodecContext *encoder;
} SubtitleTrack;

enum { SEG_COPY, SEG_ENCODE };

typedef struct {
   int kind;
   int64_t start, end;
   int64_t decode_from;
   AVCodecContext *decoder;
   AVCodecContext *encoder;
   struct SwsContext *scale;
   AVFrame *converted;
   bool feeding;
   bool decoded;
   bool complete;
   bool injected;
   Queue queue;
   int64_t frames;
} Segment;

struct Export {
   Request *request;
   const Json *args;
   AVFormatContext *input;
   AVFormatContext *output;
   int video;
   int video_out;
   AVRational video_base;
   const Json *encoder_config;
   const char *tag;
   bool length_prefixed;
   int nal_length;
   uint8_t *parameter_sets;
   size_t parameter_sets_size;
   Retimer retimer;
   AudioTrack audio[32];
   int audio_count;
   SubtitleTrack subtitles[32];
   int subtitle_count;
   int data[32];
   int data_out[32];
   int data_count;
   int map[256];
   bool mp4;
   bool matroska;
   int64_t total;
   int64_t done;
   int64_t reported;
   int64_t encoded_frames;
   /** Some span is encoded, so copied spans must carry the source's parameter sets again. */
   bool any_encode;
   int64_t copied_frames;
   AVPacket *packet;
   AVFrame *frame;
   char error[512];
};

static void fail(Export *e, const char *message) {
   if (!e->error[0]) snprintf(e->error, sizeof e->error, "%s", message);
}

static void fail_av(Export *e, int code, const char *what) {
   char reason[AV_ERROR_MAX_STRING_SIZE] = {0};
   av_strerror(code, reason, sizeof reason);
   char message[512];
   snprintf(message, sizeof message, "%s: %s", what, reason);
   fail(e, message);
}

static bool write_packet(Export *e, AVPacket *packet, int output, AVRational base) {
   if (e->error[0]) {
      av_packet_unref(packet);
      return false;
   }
   packet->stream_index = output;
   packet->pos = -1;
   av_packet_rescale_ts(packet, base, e->output->streams[output]->time_base);
   int code = av_interleaved_write_frame(e->output, packet);
   if (code < 0) {
      fail_av(e, code, "Could not write the export");
      return false;
   }
   return true;
}

static void retimer_emit(Export *e) {
   AVPacket *packet = queue_pop(&e->retimer.pending);
   if (!packet) return;
   int64_t dts = heap_pop(&e->retimer) - e->retimer.delay;
   if (e->retimer.started && dts <= e->retimer.last_dts) dts = e->retimer.last_dts + 1;
   if (dts > packet->pts) {
      fail(e, "This video's frame order could not be kept at the cuts. Try Snap to keyframes.");
      av_packet_free(&packet);
      return;
   }
   e->retimer.last_dts = dts;
   e->retimer.started = true;
   packet->dts = dts;
   write_packet(e, packet, e->video_out, e->video_base);
   av_packet_free(&packet);
}

/** Takes ownership of a video packet whose pts is already on the output clock. */
static void retimer_push(Export *e, AVPacket *packet) {
   heap_push(&e->retimer, packet->pts);
   queue_push(&e->retimer.pending, packet);
   if (e->retimer.pending.count > 192) retimer_emit(e);
}

static void retimer_flush(Export *e) {
   while (e->retimer.pending.count) retimer_emit(e);
}

/* ---- H.264 / HEVC bitstream glue ---- */

static void put_nal(Export *e, Str *out, const uint8_t *nal, size_t size) {
   if (e->length_prefixed) {
      uint8_t length[4];
      for (int i = 0; i < e->nal_length; i++) length[i] = (uint8_t)(size >> (8 * (e->nal_length - 1 - i)));
      str_append(out, (const char *)length, (size_t)e->nal_length);
   } else str_append(out, "\0\0\0\1", 4);
   str_append(out, (const char *)nal, size);
}

/** Parameter sets of the source, in the output's NAL framing, to restore the copied stream's state after encoded frames. */
static void prepare_parameter_sets(Export *e, const AVCodecParameters *p) {
   const uint8_t *x = p->extradata;
   size_t size = (size_t)p->extradata_size;
   Str out;
   str_init(&out);
   if (p->codec_id == AV_CODEC_ID_H264 && size >= 7 && x[0] == 1) {
      e->length_prefixed = true;
      e->nal_length = (x[4] & 3) + 1;
      size_t at = 5;
      for (int kind = 0; kind < 2 && at < size; kind++) {
         int count = kind == 0 ? x[at++] & 0x1F : x[at++];
         for (int i = 0; i < count && at + 2 <= size; i++) {
            size_t length = (size_t)x[at] << 8 | x[at + 1];
            at += 2;
            if (at + length > size) break;
            put_nal(e, &out, x + at, length);
            at += length;
         }
      }
   } else if (p->codec_id == AV_CODEC_ID_HEVC && size >= 23 && x[0] == 1) {
      e->length_prefixed = true;
      e->nal_length = (x[21] & 3) + 1;
      size_t at = 23;
      int arrays = x[22];
      for (int a = 0; a < arrays && at + 3 <= size; a++) {
         int type = x[at] & 0x3F;
         int count = x[at + 1] << 8 | x[at + 2];
         at += 3;
         for (int i = 0; i < count && at + 2 <= size; i++) {
            size_t length = (size_t)x[at] << 8 | x[at + 1];
            at += 2;
            if (at + length > size) break;
            if (type >= 32 && type <= 34) put_nal(e, &out, x + at, length);
            at += length;
         }
      }
   } else if (size && (p->codec_id == AV_CODEC_ID_H264 || p->codec_id == AV_CODEC_ID_HEVC || p->codec_id == AV_CODEC_ID_MPEG4 ||
                       p->codec_id == AV_CODEC_ID_MPEG2VIDEO || p->codec_id == AV_CODEC_ID_MPEG1VIDEO)) {
      /* Start-code streams carry their headers as they are. */
      str_append(&out, (const char *)x, size);
   }
   e->parameter_sets = (uint8_t *)out.data;
   e->parameter_sets_size = out.length;
}

/** Rewrites an encoder's Annex B packet into the output's framing. */
static bool frame_encoded_packet(Export *e, AVPacket *packet) {
   if (!e->length_prefixed) return true;
   Str out;
   str_init(&out);
   const uint8_t *data = packet->data;
   size_t size = (size_t)packet->size, i = 0;
   while (i + 3 <= size) {
      size_t start;
      if (data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1) start = i + 3;
      else if (i + 4 <= size && data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 0 && data[i + 3] == 1) start = i + 4;
      else {
         i++;
         continue;
      }
      size_t end = start;
      while (end + 3 <= size && !(data[end] == 0 && data[end + 1] == 0 && (data[end + 2] == 1 || (data[end + 2] == 0 && end + 3 < size && data[end + 3] == 1))))
         end++;
      if (end + 3 > size) end = size;
      while (end > start && data[end - 1] == 0) end--;
      if (end > start) put_nal(e, &out, data + start, end - start);
      i = end;
   }
   AVBufferRef *buffer = av_buffer_alloc(out.length + AV_INPUT_BUFFER_PADDING_SIZE);
   if (!buffer) {
      str_free(&out);
      return false;
   }
   memcpy(buffer->data, out.data, out.length);
   memset(buffer->data + out.length, 0, AV_INPUT_BUFFER_PADDING_SIZE);
   av_buffer_unref(&packet->buf);
   packet->buf = buffer;
   packet->data = buffer->data;
   packet->size = (int)out.length;
   str_free(&out);
   return true;
}

static void inject_parameter_sets(Export *e, AVPacket *packet) {
   if (!e->parameter_sets_size) return;
   AVBufferRef *buffer = av_buffer_alloc(e->parameter_sets_size + (size_t)packet->size + AV_INPUT_BUFFER_PADDING_SIZE);
   if (!buffer) return;
   memcpy(buffer->data, e->parameter_sets, e->parameter_sets_size);
   memcpy(buffer->data + e->parameter_sets_size, packet->data, (size_t)packet->size);
   memset(buffer->data + e->parameter_sets_size + packet->size, 0, AV_INPUT_BUFFER_PADDING_SIZE);
   int size = (int)(e->parameter_sets_size + (size_t)packet->size);
   av_buffer_unref(&packet->buf);
   packet->buf = buffer;
   packet->data = buffer->data;
   packet->size = size;
}

/* ---- Video encoding ---- */

static AVCodecContext *video_encoder(Export *e, const AVCodecContext *decoder) {
   const Json *config = e->encoder_config;
   const char *name = json_string(config, "name");
   const AVCodec *codec = name ? avcodec_find_encoder_by_name(name) : NULL;
   if (!codec) {
      fail(e, "AttaCut cannot re-encode this video at the cuts. Turn on Force lossless export or Snap to keyframes.");
      return NULL;
   }
   AVCodecContext *encoder = avcodec_alloc_context3(codec);
   const AVStream *stream = e->input->streams[e->video];
   const AVCodecParameters *p = stream->codecpar;
   const char *pixel = json_string(config, "pixelFormat");
   encoder->pix_fmt = pixel ? av_get_pix_fmt(pixel) : decoder->pix_fmt;
   encoder->width = decoder->width;
   encoder->height = decoder->height;
   encoder->time_base = stream->time_base;
   const Json *clock = json_get(config, "timeBase");
   if (json_length(clock) == 2) encoder->time_base = (AVRational){(int)clock->child->number, (int)clock->child->next->number};
   encoder->framerate = stream->avg_frame_rate.num ? stream->avg_frame_rate : stream->r_frame_rate;
   encoder->sample_aspect_ratio = p->sample_aspect_ratio.num ? p->sample_aspect_ratio : decoder->sample_aspect_ratio;
   encoder->color_primaries = p->color_primaries;
   encoder->color_trc = p->color_trc;
   encoder->colorspace = p->color_space;
   encoder->color_range = p->color_range != AVCOL_RANGE_UNSPECIFIED ? p->color_range : decoder->color_range;
   encoder->chroma_sample_location = p->chroma_location;
   encoder->field_order = p->field_order;
   encoder->thread_count = 0;
   int qscale = (int)json_int(config, "qscale", 0);
   if (qscale > 0) {
      encoder->flags |= AV_CODEC_FLAG_QSCALE;
      encoder->global_quality = qscale * FF_QP2LAMBDA;
   }
   if (json_get(config, "maxBFrames")) encoder->max_b_frames = (int)json_int(config, "maxBFrames", 0);
   if (json_bool(config, "interlacedDct", false)) encoder->flags |= AV_CODEC_FLAG_INTERLACED_DCT | AV_CODEC_FLAG_INTERLACED_ME;
   /* Copied side data such as HDR mastering metadata belongs in the encoded headers too. */
   for (int i = 0; i < p->nb_coded_side_data; i++)
      av_packet_side_data_add(&encoder->coded_side_data, &encoder->nb_coded_side_data, p->coded_side_data[i].type,
                              av_memdup(p->coded_side_data[i].data, p->coded_side_data[i].size), p->coded_side_data[i].size, 0);
   AVDictionary *options = NULL;
   const Json *list = json_get(config, "options");
   for (const Json *item = list ? list->child : NULL; item; item = item->next)
      if (item->type == JSON_STRING) av_dict_set(&options, item->key, item->string, 0);
   int code = avcodec_open2(encoder, codec, &options);
   av_dict_free(&options);
   if (code < 0) {
      avcodec_free_context(&encoder);
      fail_av(e, code, "Could not start the encoder for the cuts");
      return NULL;
   }
   return encoder;
}

static void drain_encoder(Export *e, Segment *segment, int64_t shift) {
   AVPacket *packet = av_packet_alloc();
   while (avcodec_receive_packet(segment->encoder, packet) >= 0) {
      AVPacket *owned = av_packet_clone(packet);
      av_packet_unref(packet);
      if (!owned || !frame_encoded_packet(e, owned)) {
         av_packet_free(&owned);
         fail(e, "Out of memory while encoding the cuts.");
         break;
      }
      owned->pts = av_rescale_q(owned->pts, segment->encoder->time_base, e->video_base) + shift;
      owned->dts = owned->pts;
      owned->duration = av_rescale_q(owned->duration, segment->encoder->time_base, e->video_base);
      owned->stream_index = e->video_out;
      queue_push(&segment->queue, owned);
   }
   av_packet_free(&packet);
}

static void encode_frame(Export *e, Segment *segment, AVFrame *frame, int64_t shift) {
   if (!segment->encoder) {
      segment->encoder = video_encoder(e, segment->decoder);
      if (!segment->encoder) return;
      if (segment->encoder->pix_fmt != (enum AVPixelFormat)frame->format) {
         segment->scale = sws_getContext(frame->width, frame->height, (enum AVPixelFormat)frame->format, frame->width, frame->height,
                                         segment->encoder->pix_fmt, SWS_BICUBIC | SWS_ACCURATE_RND | SWS_FULL_CHR_H_INT, NULL, NULL, NULL);
         segment->converted = av_frame_alloc();
      }
   }
   AVFrame *input = frame;
   if (segment->scale) {
      av_frame_unref(segment->converted);
      segment->converted->format = segment->encoder->pix_fmt;
      segment->converted->width = frame->width;
      segment->converted->height = frame->height;
      if (av_frame_get_buffer(segment->converted, 0) < 0 || av_frame_copy_props(segment->converted, frame) < 0) {
         fail(e, "Out of memory while encoding the cuts.");
         return;
      }
      sws_scale_frame(segment->scale, segment->converted, frame);
      input = segment->converted;
   }
   input->pict_type = segment->frames == 0 ? AV_PICTURE_TYPE_I : AV_PICTURE_TYPE_NONE;
   input->pts = av_rescale_q(frame_time(frame) - segment->start, e->video_base, segment->encoder->time_base);
   int code = avcodec_send_frame(segment->encoder, input);
   if (code < 0) {
      fail_av(e, code, "Could not encode a frame at the cut");
      return;
   }
   segment->frames++;
   e->encoded_frames++;
   drain_encoder(e, segment, shift + segment->start);
}

static void finish_encode(Export *e, Segment *segment, int64_t shift) {
   if (segment->complete) return;
   if (segment->encoder) {
      avcodec_send_frame(segment->encoder, NULL);
      drain_encoder(e, segment, shift + segment->start);
   } else if (!e->error[0]) fail(e, "No video frames were produced for this cut. Try a nearby cut or turn on Snap to keyframes.");
   segment->complete = true;
}

/** Decoded frames for an encoded part: frames before the part are references only; the part ends at its end. */
static void receive_frames(Export *e, Segment *segment, int64_t shift) {
   while (!segment->decoded && avcodec_receive_frame(segment->decoder, e->frame) >= 0) {
      int64_t time = frame_time(e->frame);
      if (time != AV_NOPTS_VALUE && time >= segment->end) segment->decoded = true;
      else if (time != AV_NOPTS_VALUE && time >= segment->start) encode_frame(e, segment, e->frame, shift);
      av_frame_unref(e->frame);
   }
   if (segment->decoded) finish_encode(e, segment, shift);
}

/* ---- Streams ---- */

static bool keep_tag(const AVOutputFormat *format, const AVCodecParameters *p) {
   unsigned int tag;
   return !format->codec_tag || av_codec_get_id(format->codec_tag, p->codec_tag) == p->codec_id ||
          !av_codec_get_tag2(format->codec_tag, p->codec_id, &tag);
}

static AVStream *copy_stream(Export *e, int index) {
   AVStream *source = e->input->streams[index];
   AVStream *stream = avformat_new_stream(e->output, NULL);
   if (!stream) return NULL;
   avcodec_parameters_copy(stream->codecpar, source->codecpar);
   if (!keep_tag(e->output->oformat, stream->codecpar)) stream->codecpar->codec_tag = 0;
   stream->time_base = source->time_base;
   stream->disposition = source->disposition;
   stream->avg_frame_rate = source->avg_frame_rate;
   stream->r_frame_rate = source->r_frame_rate;
   stream->sample_aspect_ratio = source->sample_aspect_ratio;
   av_dict_copy(&stream->metadata, source->metadata, 0);
   if (e->matroska) av_dict_set(&stream->metadata, "DURATION", NULL, 0);
   e->map[index] = stream->index;
   return stream;
}

static int read_indices(const Json *list, int *out, int limit) {
   int count = 0;
   for (const Json *item = list ? list->child : NULL; item && count < limit; item = item->next)
      if (item->type == JSON_NUMBER) out[count++] = (int)item->number;
   return count;
}

static bool open_audio_encoder(Export *e, AudioTrack *track) {
   AVStream *source = e->input->streams[track->source];
   int error = 0;
   track->decoder = open_decoder(source, 1, &error);
   if (!track->decoder) {
      fail_av(e, error, "Could not decode the audio");
      return false;
   }
   const AVCodec *codec = avcodec_find_encoder(source->codecpar->codec_id);
   if (!codec) {
      fail(e, "AttaCut cannot encode this audio format.");
      return false;
   }
   track->encoder = avcodec_alloc_context3(codec);
   AVCodecContext *encoder = track->encoder;
   encoder->sample_rate = track->decoder->sample_rate;
   encoder->sample_fmt = track->decoder->sample_fmt;
   av_channel_layout_copy(&encoder->ch_layout, &track->decoder->ch_layout);
   if (encoder->ch_layout.order == AV_CHANNEL_ORDER_UNSPEC) av_channel_layout_default(&encoder->ch_layout, encoder->ch_layout.nb_channels);
   encoder->bits_per_raw_sample = track->decoder->bits_per_raw_sample;
   encoder->time_base = (AVRational){1, encoder->sample_rate};
   if (e->output->oformat->flags & AVFMT_GLOBALHEADER) encoder->flags |= AV_CODEC_FLAG_GLOBAL_HEADER;
   /* Pick a sample format the encoder takes, closest to the decoder's. */
   const enum AVSampleFormat *formats = NULL;
#if LIBAVCODEC_VERSION_INT >= AV_VERSION_INT(61, 13, 100)
   avcodec_get_supported_config(encoder, codec, AV_CODEC_CONFIG_SAMPLE_FORMAT, 0, (const void **)&formats, NULL);
#else
   formats = codec->sample_fmts;
#endif
   if (formats) {
      bool supported = false;
      for (const enum AVSampleFormat *f = formats; *f != AV_SAMPLE_FMT_NONE; f++) supported |= *f == encoder->sample_fmt;
      if (!supported) encoder->sample_fmt = formats[0];
   }
   int code = avcodec_open2(encoder, codec, NULL);
   if (code < 0) {
      fail_av(e, code, "Could not start the audio encoder");
      return false;
   }
   track->fifo = av_audio_fifo_alloc(encoder->sample_fmt, encoder->ch_layout.nb_channels, 4096);
   track->base = encoder->time_base;
   return true;
}

static bool setup_streams(Export *e) {
   const Json *args = e->args;
   AVStream *video = copy_stream(e, e->video);
   if (!video) return false;
   e->video_out = video->index;
   e->video_base = e->input->streams[e->video]->time_base;
   if (e->tag && strlen(e->tag) == 4) video->codecpar->codec_tag = MKTAG(e->tag[0], e->tag[1], e->tag[2], e->tag[3]);
   prepare_parameter_sets(e, e->input->streams[e->video]->codecpar);

   int indices[32];
   const Json *audio = json_get(args, "audio");
   for (const Json *item = audio ? audio->child : NULL; item && e->audio_count < 32; item = item->next) {
      AudioTrack *track = &e->audio[e->audio_count];
      memset(track, 0, sizeof *track);
      track->source = (int)json_int(item, "index", -1);
      track->encode = json_bool(item, "encode", false);
      if (track->source < 0 || track->source >= (int)e->input->nb_streams) return fail(e, "Audio track not found."), false;
      AVStream *stream = copy_stream(e, track->source);
      if (!stream) return false;
      track->output = stream->index;
      track->base = e->input->streams[track->source]->time_base;
      if (track->encode) {
         if (!open_audio_encoder(e, track)) return false;
         avcodec_parameters_from_context(stream->codecpar, track->encoder);
         stream->codecpar->codec_tag = 0;
         stream->time_base = track->encoder->time_base;
      }
      e->audio_count++;
   }
   e->data_count = read_indices(json_get(args, "data"), e->data, 32);
   for (int i = 0; i < e->data_count; i++) {
      AVStream *stream = copy_stream(e, e->data[i]);
      if (!stream) return false;
      e->data_out[i] = stream->index;
   }
   int covers = read_indices(json_get(args, "covers"), indices, 32);
   for (int i = 0; i < covers; i++)
      if (!copy_stream(e, indices[i])) return false;
   const Json *subtitles = json_get(args, "subtitles");
   for (const Json *item = subtitles ? subtitles->child : NULL; item && e->subtitle_count < 32; item = item->next) {
      SubtitleTrack *track = &e->subtitles[e->subtitle_count];
      memset(track, 0, sizeof *track);
      track->source = (int)json_int(item, "index", -1);
      track->bitmap = json_bool(item, "bitmap", false);
      const char *codec = json_string(item, "codec");
      if (track->source < 0 || track->source >= (int)e->input->nb_streams) return fail(e, "Subtitle track not found."), false;
      AVStream *stream = copy_stream(e, track->source);
      if (!stream) return false;
      track->output = stream->index;
      const AVCodecDescriptor *wanted = codec ? avcodec_descriptor_get_by_name(codec) : NULL;
      if (wanted && wanted->id != stream->codecpar->codec_id) {
         track->convert = true;
         int error = 0;
         track->decoder = open_decoder(e->input->streams[track->source], 1, &error);
         const AVCodec *encoder = avcodec_find_encoder(wanted->id);
         if (!track->decoder || !encoder) return fail(e, "AttaCut cannot convert these subtitles."), false;
         track->encoder = avcodec_alloc_context3(encoder);
         track->encoder->time_base = AV_TIME_BASE_Q;
         if (track->decoder->subtitle_header) {
            track->encoder->subtitle_header = av_memdup(track->decoder->subtitle_header, (size_t)track->decoder->subtitle_header_size);
            track->encoder->subtitle_header_size = track->decoder->subtitle_header_size;
         }
         int code = avcodec_open2(track->encoder, encoder, NULL);
         if (code < 0) return fail_av(e, code, "Could not convert the subtitles"), false;
         avcodec_parameters_from_context(stream->codecpar, track->encoder);
         stream->codecpar->codec_tag = 0;
         stream->time_base = AV_TIME_BASE_Q;
      }
      e->subtitle_count++;
   }
   int attachments = read_indices(json_get(args, "attachments"), indices, 32);
   for (int i = 0; i < attachments; i++)
      if (!copy_stream(e, indices[i])) return false;
   return true;
}

static void write_chapters(Export *e) {
   const Json *chapters = json_get(e->args, "chapters");
   size_t count = json_length(chapters);
   if (!count) return;
   e->output->chapters = av_calloc(count, sizeof *e->output->chapters);
   if (!e->output->chapters) return;
   int id = 0;
   for (const Json *item = chapters->child; item; item = item->next) {
      AVChapter *chapter = av_mallocz(sizeof *chapter);
      if (!chapter) break;
      chapter->id = id++;
      chapter->time_base = (AVRational){1, 1000};
      chapter->start = llround(json_number(item, "start", 0) * 1000);
      chapter->end = llround(json_number(item, "end", 0) * 1000);
      const Json *tags = json_get(item, "tags");
      for (const Json *tag = tags ? tags->child : NULL; tag; tag = tag->next)
         if (tag->type == JSON_STRING) av_dict_set(&chapter->metadata, tag->key, tag->string, 0);
      const char *title = json_string(item, "title");
      if (title) av_dict_set(&chapter->metadata, "title", title, 0);
      e->output->chapters[e->output->nb_chapters++] = chapter;
   }
}

/* ---- Audio, subtitles and data ---- */

static void encode_audio(Export *e, AudioTrack *track, bool flush) {
   AVCodecContext *encoder = track->encoder;
   int frame_size = encoder->frame_size > 0 ? encoder->frame_size : 4096;
   AVFrame *frame = av_frame_alloc();
   AVPacket *packet = av_packet_alloc();
   while (av_audio_fifo_size(track->fifo) >= frame_size || (flush && av_audio_fifo_size(track->fifo) > 0)) {
      int samples = FFMIN(frame_size, av_audio_fifo_size(track->fifo));
      frame->nb_samples = samples;
      frame->format = encoder->sample_fmt;
      frame->sample_rate = encoder->sample_rate;
      av_channel_layout_copy(&frame->ch_layout, &encoder->ch_layout);
      if (av_frame_get_buffer(frame, 0) < 0) break;
      av_audio_fifo_read(track->fifo, (void **)frame->data, samples);
      frame->pts = track->written;
      track->written += samples;
      if (avcodec_send_frame(encoder, frame) < 0) break;
      av_frame_unref(frame);
      while (avcodec_receive_packet(encoder, packet) >= 0) write_packet(e, packet, track->output, encoder->time_base);
   }
   if (flush) {
      avcodec_send_frame(encoder, NULL);
      while (avcodec_receive_packet(encoder, packet) >= 0) write_packet(e, packet, track->output, encoder->time_base);
   }
   av_frame_free(&frame);
   av_packet_free(&packet);
}

/** Decoded lossless audio, trimmed to the clip to the sample. */
static void decode_audio(Export *e, AudioTrack *track, AVPacket *packet, int64_t start, int64_t end) {
   AVStream *stream = e->input->streams[track->source];
   if (avcodec_send_packet(track->decoder, packet) < 0) return;
   AVFrame *frame = e->frame;
   int rate = track->decoder->sample_rate;
   AVRational sample_base = {1, rate};
   int64_t first = av_rescale_q(start, e->video_base, sample_base), last = av_rescale_q(end, e->video_base, sample_base);
   while (avcodec_receive_frame(track->decoder, frame) >= 0) {
      int64_t time = frame_time(frame);
      if (time == AV_NOPTS_VALUE) {
         av_frame_unref(frame);
         continue;
      }
      int64_t at = av_rescale_q(time, stream->time_base, sample_base);
      int64_t from = FFMAX(first, at), to = FFMIN(last, at + frame->nb_samples);
      if (to > from) {
         int offset = (int)(from - at), count = (int)(to - from);
         uint8_t *planes[AV_NUM_DATA_POINTERS];
         int bytes = av_get_bytes_per_sample((enum AVSampleFormat)frame->format);
         bool planar = av_sample_fmt_is_planar((enum AVSampleFormat)frame->format);
         int channels = frame->ch_layout.nb_channels;
         for (int c = 0; c < (planar ? channels : 1); c++) planes[c] = frame->extended_data[c] + (size_t)offset * bytes * (planar ? 1 : channels);
         if ((enum AVSampleFormat)frame->format == track->encoder->sample_fmt) av_audio_fifo_write(track->fifo, (void **)planes, count);
         else fail(e, "This audio's sample format cannot be trimmed exactly.");
      }
      av_frame_unref(frame);
   }
   encode_audio(e, track, false);
}

static void write_subtitle(Export *e, SubtitleTrack *track, AVPacket *packet, int64_t start, int64_t end, int64_t offset) {
   AVStream *stream = e->input->streams[track->source];
   int64_t s = av_rescale_q(start, e->video_base, stream->time_base), finish = av_rescale_q(end, e->video_base, stream->time_base);
   int64_t shift = av_rescale_q(offset, e->video_base, stream->time_base);
   int64_t pts = packet->pts, duration = packet->duration > 0 ? packet->duration : 0;
   if (track->bitmap) {
      /* Bitmap subtitles cannot be re-cut; a picture shows from its packet to the next. */
      if (pts < s || pts >= finish) return;
      packet->pts = pts - s + shift;
      packet->dts = packet->pts;
      write_packet(e, packet, track->output, stream->time_base);
      return;
   }
   int64_t from = FFMAX(pts, s), to = duration ? FFMIN(pts + duration, finish) : finish;
   if (pts >= finish || (duration && pts + duration <= s) || to <= from) return;
   if (!track->convert) {
      packet->pts = from - s + shift;
      packet->dts = packet->pts;
      packet->duration = duration ? to - from : 0;
      write_packet(e, packet, track->output, stream->time_base);
      return;
   }
   AVSubtitle subtitle;
   int got = 0;
   if (avcodec_decode_subtitle2(track->decoder, &subtitle, &got, packet) < 0 || !got) return;
   uint8_t buffer[1 << 16];
   subtitle.pts = av_rescale_q(from - s + shift, stream->time_base, AV_TIME_BASE_Q);
   subtitle.start_display_time = 0;
   subtitle.end_display_time = (uint32_t)av_rescale_q(to - from, stream->time_base, (AVRational){1, 1000});
   int size = avcodec_encode_subtitle(track->encoder, buffer, sizeof buffer, &subtitle);
   if (size > 0) {
      AVPacket *out = av_packet_alloc();
      if (out && av_new_packet(out, size) >= 0) {
         memcpy(out->data, buffer, (size_t)size);
         out->pts = out->dts = subtitle.pts;
         out->duration = av_rescale_q(subtitle.end_display_time, (AVRational){1, 1000}, AV_TIME_BASE_Q);
         write_packet(e, out, track->output, AV_TIME_BASE_Q);
      }
      av_packet_free(&out);
   }
   avsubtitle_free(&subtitle);
}

/* ---- Clips ---- */

typedef struct {
   int64_t start, end;
   Segment segments[3];
   int count;
} Clip;

static bool parse_clip(Export *e, const Json *item, Clip *clip) {
   memset(clip, 0, sizeof *clip);
   clip->start = json_int(item, "start", 0);
   clip->end = json_int(item, "end", 0);
   const Json *spans = json_get(item, "spans");
   for (const Json *span = spans ? spans->child : NULL; span && clip->count < 3; span = span->next) {
      Segment *segment = &clip->segments[clip->count++];
      segment->kind = json_bool(span, "encode", false) ? SEG_ENCODE : SEG_COPY;
      segment->start = json_int(span, "start", 0);
      segment->end = json_int(span, "end", 0);
      segment->decode_from = json_int(span, "decodeFrom", segment->start);
   }
   if (clip->end <= clip->start || !clip->count) {
      fail(e, "The selected range is outside the video.");
      return false;
   }
   return true;
}

static void release_segments(Clip *clip) {
   for (int i = 0; i < clip->count; i++) {
      Segment *s = &clip->segments[i];
      avcodec_free_context(&s->decoder);
      avcodec_free_context(&s->encoder);
      sws_freeContext(s->scale);
      av_frame_free(&s->converted);
      queue_clear(&s->queue);
   }
}

/** Sends finished parts to the retimer in order; a part waits until every part before it is complete. */
static void release_ready(Export *e, Clip *clip) {
   for (int i = 0; i < clip->count; i++) {
      Segment *s = &clip->segments[i];
      AVPacket *packet;
      while ((packet = queue_pop(&s->queue))) retimer_push(e, packet);
      if (!s->complete) return;
   }
}

static void progress(Export *e, int64_t position) {
   if (e->total <= 0) return;
   int64_t value = e->done + position;
   if (value - e->reported > e->total / 200) {
      e->reported = value;
      send_progress(e->request, 0.95 * (double)value / (double)e->total, e->encoded_frames ? "encoding" : "copying");
   }
}

/** Audio, subtitle and data packets of one clip. */
static void write_other(Export *e, const Clip *clip, int64_t offset, bool first_clip, AVPacket *packet, bool *audio_done) {
   int index = packet->stream_index;
   AVStream *stream = e->input->streams[index];
   AVRational base = stream->time_base;
   int64_t s = av_rescale_q(clip->start, e->video_base, base), finish = av_rescale_q(clip->end, e->video_base, base);
   int64_t moved = av_rescale_q(offset, e->video_base, base);
   if (packet->pts == AV_NOPTS_VALUE) return;
   for (int i = 0; i < e->audio_count; i++) {
      AudioTrack *track = &e->audio[i];
      if (track->source != index) continue;
      if (packet->pts >= finish) {
         audio_done[i] = true;
         return;
      }
      if (track->encode) {
         if (packet->pts + packet->duration >= s - av_rescale_q(1, (AVRational){1, 1}, base)) decode_audio(e, track, packet, clip->start, clip->end);
         return;
      }
      /* MP4 keeps the packet that crosses the cut and the one before it for an edit list to trim; later clips start clean. */
      bool keep = e->mp4 && first_clip ? packet->pts + 2 * packet->duration > s : packet->pts >= s;
      if (keep) {
         AVPacket *copy = av_packet_clone(packet);
         copy->pts += moved - s;
         copy->dts = copy->dts == AV_NOPTS_VALUE ? copy->pts : copy->dts + moved - s;
         write_packet(e, copy, track->output, base);
         av_packet_free(&copy);
      }
      return;
   }
   for (int i = 0; i < e->subtitle_count; i++)
      if (e->subtitles[i].source == index) {
         write_subtitle(e, &e->subtitles[i], packet, clip->start, clip->end, offset);
         return;
      }
   for (int i = 0; i < e->data_count; i++)
      if (e->data[i] == index && packet->pts >= s && packet->pts < finish) {
         AVPacket *copy = av_packet_clone(packet);
         copy->pts += moved - s;
         copy->dts = copy->pts;
         write_packet(e, copy, e->data_out[i], base);
         av_packet_free(&copy);
         return;
      }
}

typedef enum { CLIP_DONE, CLIP_RETRY, CLIP_FAILED } ClipResult;

/** One pass over a clip's packets, starting `back` ticks before its first keyframe. */
static ClipResult run_clip(Export *e, Clip *clip, int64_t offset, bool first_clip, int64_t back) {
   AVStream *video = e->input->streams[e->video];
   int64_t first_key = INT64_MAX;
   for (int i = 0; i < clip->count; i++) {
      Segment *s = &clip->segments[i];
      int64_t from = s->kind == SEG_ENCODE ? s->decode_from : s->start;
      if (from < first_key) first_key = from;
   }
   int64_t video_start = video->start_time == AV_NOPTS_VALUE ? 0 : video->start_time;
   int64_t target = first_key - back;
   bool from_start = target <= video_start;
   if (from_start) {
      if ((e->input->iformat->flags & AVFMT_TS_DISCONT) || !avformat_index_get_entries_count(video)) av_seek_frame(e->input, -1, 0, AVSEEK_FLAG_BYTE);
      else avformat_seek_file(e->input, e->video, INT64_MIN, video_start, video_start, 0);
   } else av_seek_frame(e->input, e->video, target, AVSEEK_FLAG_BACKWARD);
   for (int i = 0; i < e->audio_count; i++)
      if (e->audio[i].decoder) avcodec_flush_buffers(e->audio[i].decoder);
   bool started = false;
   bool audio_done[32] = {0};
   bool video_done = false;
   bool eof = false;
   Queue held;
   memset(&held, 0, sizeof held);
   int64_t one_second = av_rescale_q(1, (AVRational){1, 1}, e->video_base);
   int64_t shift = offset - clip->start;
   while (!e->error[0] && !request_cancelled(e->request)) {
      bool finished = video_done;
      for (int i = 0; i < e->audio_count; i++) finished &= audio_done[i];
      if (finished) break;
      AVPacket *packet = e->packet;
      int code = av_read_frame(e->input, packet);
      if (code < 0) {
         eof = true;
         break;
      }
      int index = packet->stream_index;
      if (index == e->video) {
         bool key = packet->flags & AV_PKT_FLAG_KEY;
         if (!started) {
            bool passed = packet->dts != AV_NOPTS_VALUE ? packet->dts > first_key : packet->pts != AV_NOPTS_VALUE && packet->pts > first_key + 2 * one_second;
            if (packet->pts != AV_NOPTS_VALUE && key && packet->pts >= first_key) {
               started = true;
               AVPacket *other;
               while ((other = queue_pop(&held))) {
                  write_other(e, clip, offset, first_clip, other, audio_done);
                  av_packet_free(&other);
               }
            } else if (passed) {
               if (from_start) {
                  av_packet_unref(packet);
                  break;
               }
               av_packet_unref(packet);
               queue_clear(&held);
               return CLIP_RETRY;
            } else {
               av_packet_unref(packet);
               continue;
            }
         }
         if (packet->pts == AV_NOPTS_VALUE) {
            av_packet_unref(packet);
            continue;
         }
         bool all_complete = true;
         for (int i = 0; i < clip->count; i++) {
            Segment *s = &clip->segments[i];
            if (s->kind == SEG_COPY) {
               if (packet->pts >= s->start && packet->pts < s->end && !(packet->flags & AV_PKT_FLAG_DISCARD)) {
                  AVPacket *copy = av_packet_clone(packet);
                  if (!s->injected && key) {
                     /* After encoded frames the decoder holds their parameter sets; restore the source's. */
                     if (e->any_encode) inject_parameter_sets(e, copy);
                     s->injected = true;
                  }
                  copy->pts += shift;
                  copy->dts = copy->pts;
                  queue_push(&s->queue, copy);
                  e->copied_frames++;
               }
               if (packet->dts != AV_NOPTS_VALUE && packet->pts >= s->end && packet->dts >= s->end) s->complete = true;
            } else if (!s->complete) {
               if (!s->feeding && key && packet->pts == s->decode_from) {
                  int error = 0;
                  s->decoder = open_decoder(video, 0, &error);
                  if (!s->decoder) {
                     fail_av(e, error, "Could not decode the video");
                     break;
                  }
                  s->feeding = true;
               }
               if (s->feeding) {
                  if (avcodec_send_packet(s->decoder, packet) < 0 && !e->error[0]) {
                     /* A damaged packet is skipped like players skip it; the frame check catches a visible change. */
                  }
                  receive_frames(e, s, shift);
               }
            }
            all_complete &= s->complete;
         }
         release_ready(e, clip);
         progress(e, packet->pts - clip->start);
         if (all_complete) video_done = true;
         else if (packet->dts != AV_NOPTS_VALUE && packet->dts > clip->end + 10 * one_second) {
            /* Far past the end: whatever remains open is complete. */
            for (int i = 0; i < clip->count; i++)
               if (clip->segments[i].kind == SEG_COPY) clip->segments[i].complete = true;
         }
         av_packet_unref(packet);
         continue;
      }
      if (index >= 256 || e->map[index] < 0) {
         av_packet_unref(packet);
         continue;
      }
      if (!started) {
         queue_push(&held, av_packet_clone(packet));
         av_packet_unref(packet);
         continue;
      }
      if (video_done && packet->dts != AV_NOPTS_VALUE &&
          av_rescale_q(packet->dts, e->input->streams[index]->time_base, e->video_base) > clip->end + 10 * one_second)
         break;
      write_other(e, clip, offset, first_clip, packet, audio_done);
      av_packet_unref(packet);
   }
   queue_clear(&held);
   if (request_cancelled(e->request)) return CLIP_FAILED;
   if (!started && !e->error[0]) {
      if (!from_start) return CLIP_RETRY;
      fail(e, "No video frames were found for this cut.");
   }
   if (eof || video_done)
      for (int i = 0; i < clip->count; i++) {
         Segment *s = &clip->segments[i];
         if (s->kind == SEG_ENCODE && !s->complete && s->decoder) {
            avcodec_send_packet(s->decoder, NULL);
            receive_frames(e, s, shift);
            finish_encode(e, s, shift);
         }
         s->complete = true;
      }
   release_ready(e, clip);
   return e->error[0] ? CLIP_FAILED : CLIP_DONE;
}

/** Largest gap between presentation and decode time near the cuts: the delay every rebuilt DTS keeps. */
static int64_t reorder_delay(Export *e, const Json *clips) {
   int64_t delay = 0;
   for (const Json *item = clips ? clips->child : NULL; item; item = item->next) {
      PacketTable table;
      table_init(&table);
      int64_t start = json_int(item, "start", 0);
      if (read_window(e->request, json_string(e->args, "path"), e->video, start, start, &table))
         for (size_t i = 0; i < table.count; i++)
            if (table.pts[i] - table.dts[i] > delay) delay = table.pts[i] - table.dts[i];
      table_free(&table);
   }
   return delay;
}

void op_export(Request *request) {
   const char *path = json_string(request->args, "path");
   const char *output = json_string(request->args, "output");
   if (!path || !output) return send_error(request, "Missing path or output");
   Export *e = calloc(1, sizeof *e);
   e->request = request;
   e->args = request->args;
   for (int i = 0; i < 256; i++) e->map[i] = -1;
   e->input = open_source(request, path);
   if (!e->input) {
      free(e);
      return;
   }
   e->video = (int)json_int(request->args, "video", primary_video_index(e->input));
   const Json *video_config = json_get(request->args, "videoOptions");
   e->encoder_config = json_get(video_config, "encoder");
   e->tag = json_string(video_config, "tag");
   const Json *clips = json_get(request->args, "clips");
   int code = avformat_alloc_output_context2(&e->output, NULL, json_string(request->args, "format"), output);
   if (code < 0) fail_av(e, code, "Could not create the export");
   if (!e->error[0]) {
      const char *name = e->output->oformat->name;
      e->mp4 = strstr(name, "mp4") || strstr(name, "mov") || strstr(name, "ipod");
      e->matroska = strstr(name, "matroska") || strstr(name, "webm");
      if (e->matroska) e->output->avoid_negative_ts = AVFMT_AVOID_NEG_TS_DISABLED;
      av_dict_copy(&e->output->metadata, e->input->metadata, 0);
      if (e->matroska) av_dict_set(&e->output->metadata, "DURATION", NULL, 0);
      e->output->interrupt_callback.callback = request_interrupt;
      e->output->interrupt_callback.opaque = request;
      e->retimer.delay = reorder_delay(e, clips);
   }
   if (!e->error[0] && setup_streams(e)) {
      write_chapters(e);
      if (!(e->output->oformat->flags & AVFMT_NOFILE)) {
         code = avio_open2(&e->output->pb, output, AVIO_FLAG_WRITE, &e->output->interrupt_callback, NULL);
         if (code < 0) fail_av(e, code, "Could not create the export file");
      }
      AVDictionary *options = NULL;
      const Json *muxer = json_get(request->args, "muxerOptions");
      for (const Json *item = muxer ? muxer->child : NULL; item; item = item->next)
         if (item->type == JSON_STRING) av_dict_set(&options, item->key, item->string, 0);
      if (!e->error[0]) {
         code = avformat_write_header(e->output, &options);
         if (code < 0) fail_av(e, code, "Could not start the export");
      }
      av_dict_free(&options);
   }
   e->packet = av_packet_alloc();
   e->frame = av_frame_alloc();
   if (!e->error[0]) {
      /* Cover pictures are a single packet each. */
      for (unsigned i = 0; i < e->input->nb_streams; i++) {
         AVStream *stream = e->input->streams[i];
         if (e->map[i] >= 0 && (stream->disposition & AV_DISPOSITION_ATTACHED_PIC) && stream->attached_pic.size) {
            AVPacket *picture = av_packet_clone(&stream->attached_pic);
            picture->pts = picture->dts = 0;
            write_packet(e, picture, e->map[i], stream->time_base);
            av_packet_free(&picture);
         }
      }
      for (const Json *item = clips ? clips->child : NULL; item; item = item->next) {
         e->total += json_int(item, "end", 0) - json_int(item, "start", 0);
         const Json *spans = json_get(item, "spans");
         for (const Json *span = spans ? spans->child : NULL; span; span = span->next) e->any_encode |= json_bool(span, "encode", false);
      }
   }
   int64_t offset = 0;
   bool first = true;
   for (const Json *item = clips ? clips->child : NULL; item && !e->error[0] && !request_cancelled(request); item = item->next) {
      Clip clip;
      if (!parse_clip(e, item, &clip)) break;
      int64_t second = av_rescale_q(1, (AVRational){1, 1}, e->video_base);
      ClipResult result;
      for (int64_t back = second;; back *= 4) {
         result = run_clip(e, &clip, offset, first, back);
         if (result != CLIP_RETRY) break;
         release_segments(&clip);
         parse_clip(e, item, &clip);
      }
      release_segments(&clip);
      e->done += clip.end - clip.start;
      offset += clip.end - clip.start;
      first = false;
   }
   if (!e->error[0] && !request_cancelled(request)) {
      retimer_flush(e);
      for (int i = 0; i < e->audio_count; i++)
         if (e->audio[i].encode) encode_audio(e, &e->audio[i], true);
      code = av_write_trailer(e->output);
      if (code < 0) fail_av(e, code, "Could not finish the export");
   }
   queue_clear(&e->retimer.pending);
   for (int i = 0; i < e->audio_count; i++) {
      avcodec_free_context(&e->audio[i].decoder);
      avcodec_free_context(&e->audio[i].encoder);
      if (e->audio[i].fifo) av_audio_fifo_free(e->audio[i].fifo);
   }
   for (int i = 0; i < e->subtitle_count; i++) {
      avcodec_free_context(&e->subtitles[i].decoder);
      avcodec_free_context(&e->subtitles[i].encoder);
   }
   if (e->output) {
      if (e->output->pb && !(e->output->oformat->flags & AVFMT_NOFILE)) avio_closep(&e->output->pb);
      avformat_free_context(e->output);
   }
   avformat_close_input(&e->input);
   av_packet_free(&e->packet);
   av_frame_free(&e->frame);
   free(e->parameter_sets);
   if (request_cancelled(request)) send_error(request, "Cancelled");
   else if (e->error[0]) send_error(request, "%s", e->error);
   else {
      Str json;
      str_init(&json);
      js_begin_object(&json);
      js_key(&json, "encodedFrames");
      js_int(&json, e->encoded_frames);
      js_key(&json, "copiedFrames");
      js_int(&json, e->copied_frames);
      js_end_object(&json);
      send_result(request, &json);
      str_free(&json);
   }
   free(e);
}
