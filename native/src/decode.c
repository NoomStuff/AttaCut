#include <math.h>
#include <string.h>
#include <libavfilter/buffersink.h>
#include <libavfilter/buffersrc.h>
#include <libavutil/channel_layout.h>
#include <libavutil/display.h>
#include <libavutil/opt.h>
#include <libavutil/pixdesc.h>
#include "decode.h"

bool reader_open(FrameReader *reader, Request *request, const char *path, int index, int threads) {
   memset(reader, 0, sizeof *reader);
   reader->skip_before = AV_NOPTS_VALUE;
   reader->request = request;
   reader->path = path;
   reader->format = open_source(request, path);
   if (!reader->format) return false;
   if (index < 0) index = primary_video_index(reader->format);
   if (index < 0 || index >= (int)reader->format->nb_streams) {
      send_error(request, "This file does not contain a video track.");
      reader_close(reader);
      return false;
   }
   reader->index = index;
   reader->stream = reader->format->streams[index];
   read_only(reader->format, index);
   int error = 0;
   reader->decoder = open_decoder(reader->stream, threads, &error);
   if (!reader->decoder) {
      send_av_error(request, error, "Could not decode the video");
      reader_close(reader);
      return false;
   }
   reader->packet = av_packet_alloc();
   reader->frame = av_frame_alloc();
   return true;
}

void reader_close(FrameReader *reader) {
   av_frame_free(&reader->held);
   av_frame_free(&reader->ahead);
   av_frame_free(&reader->frame);
   av_packet_free(&reader->packet);
   avcodec_free_context(&reader->decoder);
   if (reader->format) avformat_close_input(&reader->format);
}

void reader_seek(FrameReader *reader, int64_t pts) {
   const AVStream *stream = reader->stream;
   bool sound = stream->codecpar->codec_type == AVMEDIA_TYPE_AUDIO;
   if (!(sound && seek_by_picture(reader->format, av_rescale_q(pts, stream->time_base, AV_TIME_BASE_Q))) &&
       (pts <= known_time(stream->start_time) || av_seek_frame(reader->format, reader->index, pts, AVSEEK_FLAG_BACKWARD) < 0))
      seek_start(reader->format, reader->index);
   avcodec_flush_buffers(reader->decoder);
   reader->draining = false;
   reader->finished = false;
   av_frame_free(&reader->held);
   av_frame_free(&reader->ahead);
}

void skip_unreferenced(AVCodecContext *decoder, const AVPacket *packet, int64_t before) {
   /* A decoder set to keyframes only already skips more than this. */
   if (decoder->skip_frame > AVDISCARD_NONREF) return;
   bool skip = decoder->codec_id == AV_CODEC_ID_H264 && packet->pts != AV_NOPTS_VALUE && packet->pts < before;
   decoder->skip_frame = skip ? AVDISCARD_NONREF : AVDISCARD_DEFAULT;
}

int64_t frame_time(const AVFrame *frame) { return frame->best_effort_timestamp != AV_NOPTS_VALUE ? frame->best_effort_timestamp : frame->pts; }

AVFrame *reader_next(FrameReader *reader) {
   av_frame_unref(reader->frame);
   while (!request_cancelled(reader->request) && !reader->finished) {
      int code = avcodec_receive_frame(reader->decoder, reader->frame);
      if (code >= 0) return reader->frame;
      if (code == AVERROR_EOF) {
         reader->finished = true;
         break;
      }
      if (reader->draining) {
         reader->finished = true;
         break;
      }
      code = read_packet(reader->format, reader->packet);
      if (code < 0) {
         reader->draining = true;
         avcodec_send_packet(reader->decoder, NULL);
         continue;
      }
      if (reader->packet->stream_index == reader->index) {
         skip_unreferenced(reader->decoder, reader->packet, reader->skip_before);
         avcodec_send_packet(reader->decoder, reader->packet);
      }
      av_packet_unref(reader->packet);
   }
   return NULL;
}

/** Whether decoding on reaches `pts` without passing a keyframe a seek could start from. */
static bool reader_continues(const FrameReader *reader, int64_t pts, int64_t second) {
   if (!reader->held || frame_time(reader->held) > pts) return false;
   if (pts - frame_time(reader->held) <= second) return true;
   const AVIndexEntry *key = avformat_index_get_entry_from_timestamp(reader->stream, pts, AVSEEK_FLAG_BACKWARD);
   return key && key->timestamp <= frame_time(reader->held);
}

/** Decodes until a frame after `pts`, keeping the last one at or before it. */
static void reader_advance(FrameReader *reader, int64_t pts) {
   for (;;) {
      if (!reader->ahead) {
         AVFrame *frame = reader_next(reader);
         if (!frame) return;
         if (frame_time(frame) == AV_NOPTS_VALUE) continue;
         reader->ahead = av_frame_clone(frame);
         if (!reader->ahead) return;
      }
      if (frame_time(reader->ahead) > pts) return;
      av_frame_free(&reader->held);
      FFSWAP(AVFrame *, reader->held, reader->ahead);
      if (frame_time(reader->held) == pts) return;
   }
}

AVFrame *reader_frame_at(FrameReader *reader, int64_t pts) {
   int64_t second = av_rescale_q(1, (AVRational){1, 1}, reader->stream->time_base);
   int64_t start = known_time(reader->stream->start_time);
   bool continues = reader_continues(reader, pts, second);
   reader->skip_before = reader->decoder->skip_frame > AVDISCARD_NONREF ? AV_NOPTS_VALUE : pts - second / 4;
   if (continues) {
      reader_advance(reader, pts);
      if (frame_time(reader->held) >= reader->skip_before) return av_frame_clone(reader->held);
   }
   for (int64_t back = 0;; back = back ? back * 4 : second) {
      bool from_start = pts - back <= start;
      reader_seek(reader, from_start ? start : pts - back);
      reader_advance(reader, pts);
      if (reader->held && frame_time(reader->held) < reader->skip_before) {
         /* The frame showing at `pts` may be one that was passed over. */
         reader->skip_before = AV_NOPTS_VALUE;
         reader_seek(reader, from_start ? start : pts - back);
         reader_advance(reader, pts);
      }
      if (reader->held) return av_frame_clone(reader->held);
      /* A frame after the target with none before it is right only when nothing precedes it. */
      if (from_start) return reader->ahead ? av_frame_clone(reader->ahead) : NULL;
      /* Seeks in unindexed streams can land after the target, or past every frame near the end. */
      if (request_cancelled(reader->request)) return NULL;
   }
}

void rotation_filters(const AVStream *stream, char *out, size_t size) {
   out[0] = 0;
   const AVCodecParameters *p = stream->codecpar;
   const AVPacketSideData *side = av_packet_side_data_get(p->coded_side_data, p->nb_coded_side_data, AV_PKT_DATA_DISPLAYMATRIX);
   if (!side || side->size < 9 * 4) return;
   const int32_t *matrix = (const int32_t *)side->data;
   double theta = -av_display_rotation_get(matrix);
   if (isnan(theta)) return;
   theta -= 360 * floor(theta / 360 + 0.9 / 360);
   bool flipped = (int64_t)matrix[0] * matrix[4] - (int64_t)matrix[1] * matrix[3] < 0;
   const char *turn = fabs(theta - 90) < 1 ? "transpose=clock," : fabs(theta - 180) < 1 ? "hflip,vflip," : fabs(theta - 270) < 1 ? "transpose=cclock," : "";
   snprintf(out, size, "%s%s", turn, flipped ? "hflip," : "");
}

bool is_hdr(const AVCodecParameters *p) { return p->color_trc == AVCOL_TRC_SMPTE2084 || p->color_trc == AVCOL_TRC_ARIB_STD_B67; }

void tonemap_filters(const AVCodecParameters *p, const char *format, char *out, size_t size) {
   out[0] = 0;
   if (!is_hdr(p)) return;
   const char *primaries = p->color_primaries == AVCOL_PRI_UNSPECIFIED ? "bt2020" : av_color_primaries_name(p->color_primaries);
   const char *space = p->color_space == AVCOL_SPC_UNSPECIFIED ? "bt2020nc" : av_color_space_name(p->color_space);
   snprintf(out, size,
            "zscale=pin=%s:tin=%s:min=%s:t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=mobius:desat=0,zscale=t=bt709:m=bt709:r=tv,"
            "format=%s,",
            primaries, av_color_transfer_name(p->color_trc), space, format);
}

bool video_graph_open(VideoGraph *graph, Request *request, const AVStream *stream, const AVCodecContext *decoder, const char *chain) {
   memset(graph, 0, sizeof *graph);
   graph->graph = avfilter_graph_alloc();
   if (!graph->graph) return false;
   graph->graph->nb_threads = 1;
   char arguments[512];
   AVRational sar = decoder->sample_aspect_ratio.num ? decoder->sample_aspect_ratio : stream->codecpar->sample_aspect_ratio;
   snprintf(arguments, sizeof arguments, "video_size=%dx%d:pix_fmt=%d:time_base=%d/%d:pixel_aspect=%d/%d:colorspace=%d:range=%d", decoder->width,
            decoder->height, decoder->pix_fmt, stream->time_base.num, stream->time_base.den, sar.num ? sar.num : 1, sar.den ? sar.den : 1,
            decoder->colorspace, decoder->color_range);
   AVFilterInOut *inputs = NULL, *outputs = NULL;
   int code = avfilter_graph_create_filter(&graph->source, avfilter_get_by_name("buffer"), "in", arguments, NULL, graph->graph);
   if (code >= 0) code = avfilter_graph_create_filter(&graph->sink, avfilter_get_by_name("buffersink"), "out", NULL, NULL, graph->graph);
   if (code >= 0) {
      outputs = avfilter_inout_alloc();
      inputs = avfilter_inout_alloc();
      outputs->name = av_strdup("in");
      outputs->filter_ctx = graph->source;
      inputs->name = av_strdup("out");
      inputs->filter_ctx = graph->sink;
      code = avfilter_graph_parse_ptr(graph->graph, chain && chain[0] ? chain : "null", &inputs, &outputs, NULL);
   }
   if (code >= 0) code = avfilter_graph_config(graph->graph, NULL);
   avfilter_inout_free(&inputs);
   avfilter_inout_free(&outputs);
   if (code < 0) {
      video_graph_close(graph);
      send_av_error(request, code, "Could not prepare the picture");
      return false;
   }
   return true;
}

void video_graph_close(VideoGraph *graph) { avfilter_graph_free(&graph->graph); }

void widest_layout(const AVFormatContext *format, const int *tracks, int count, char *out, size_t size) {
   out[0] = 0;
   int widest = -1;
   for (int i = 0; i < count; i++) {
      const AVCodecParameters *p = format->streams[tracks[i]]->codecpar;
      if (widest < 0 || p->ch_layout.nb_channels > format->streams[widest]->codecpar->ch_layout.nb_channels) widest = tracks[i];
   }
   if (widest < 0) return;
   AVChannelLayout layout;
   const AVChannelLayout *source = &format->streams[widest]->codecpar->ch_layout;
   if (source->order == AV_CHANNEL_ORDER_UNSPEC) av_channel_layout_default(&layout, source->nb_channels);
   else av_channel_layout_copy(&layout, source);
   av_channel_layout_describe(&layout, out, size);
   av_channel_layout_uninit(&layout);
}

bool audio_mix_open(AudioMix *mix, Request *request, const char *path, const int *tracks, int count, double seconds, int rate, const char *layout,
                    const char *sample_format, const char *chain) {
   memset(mix, 0, sizeof *mix);
   mix->request = request;
   if (count <= 0 || count > 32) {
      send_error(request, "Choose between 1 and 32 audio tracks.");
      return false;
   }
   mix->format = open_source(request, path);
   if (!mix->format) return false;
   mix->count = count;
   for (unsigned i = 0; i < mix->format->nb_streams; i++) mix->format->streams[i]->discard = AVDISCARD_ALL;
   for (int i = 0; i < count; i++) {
      if (tracks[i] < 0 || tracks[i] >= (int)mix->format->nb_streams || mix->format->streams[tracks[i]]->codecpar->codec_type != AVMEDIA_TYPE_AUDIO) {
         send_error(request, "Audio track not found.");
         audio_mix_close(mix);
         return false;
      }
      mix->tracks[i] = tracks[i];
      mix->format->streams[tracks[i]]->discard = AVDISCARD_DEFAULT;
      int error = 0;
      mix->decoders[i] = open_decoder(mix->format->streams[tracks[i]], 1, &error);
      if (!mix->decoders[i]) {
         send_av_error(request, error, "Could not decode the audio");
         audio_mix_close(mix);
         return false;
      }
   }
   mix->origin = known_time(mix->format->start_time);
   char mix_layout[128];
   widest_layout(mix->format, mix->tracks, count, mix_layout, sizeof mix_layout);
   Str description;
   str_init(&description);
   /* Rate 0 keeps the tracks' own rate when they share one, so nothing is resampled. */
   if (rate <= 0) {
      rate = mix->decoders[0]->sample_rate;
      for (int i = 1; i < count; i++)
         if (mix->decoders[i]->sample_rate != rate) rate = 48000;
   }
   /* swresample counts first_pts in input samples, so each track aligns at its own rate. */
   for (int i = 0; i < count; i++)
      str_printf(&description, "[t%d]aresample=%d:async=1:first_pts=%lld[a%d];", i, rate, (long long)llround(seconds * mix->decoders[i]->sample_rate), i);
   if (count > 1) {
      /* Tracks recorded side by side, such as game and microphone, play at their recorded levels rather than 1/n each. */
      for (int i = 0; i < count; i++) str_printf(&description, "[a%d]", i);
      str_printf(&description, "amix=inputs=%d:duration=longest:normalize=0%s%s,", count, mix_layout[0] ? ",aformat=channel_layouts=" : "", mix_layout);
   } else str_printf(&description, "[a0]");
   if (count == 1) str_printf(&description, "anull,");
   str_printf(&description, "atrim=start=%.9f,%saformat=sample_fmts=%s:sample_rates=%d%s%s", seconds, chain && chain[0] ? chain : "", sample_format, rate,
              layout && layout[0] ? ":channel_layouts=" : "", layout && layout[0] ? layout : "");
   mix->graph = avfilter_graph_alloc();
   mix->graph->nb_threads = 1;
   AVFilterInOut *outputs = NULL, *inputs = avfilter_inout_alloc();
   int code = avfilter_graph_create_filter(&mix->sink, avfilter_get_by_name("abuffersink"), "out", NULL, NULL, mix->graph);
   for (int i = 0; code >= 0 && i < count; i++) {
      AVCodecContext *decoder = mix->decoders[i];
      AVStream *stream = mix->format->streams[tracks[i]];
      char channel_layout[128] = "";
      if (decoder->ch_layout.order == AV_CHANNEL_ORDER_UNSPEC) {
         AVChannelLayout fallback;
         av_channel_layout_default(&fallback, decoder->ch_layout.nb_channels);
         av_channel_layout_describe(&fallback, channel_layout, sizeof channel_layout);
      } else av_channel_layout_describe(&decoder->ch_layout, channel_layout, sizeof channel_layout);
      char arguments[512], name[16];
      snprintf(arguments, sizeof arguments, "time_base=%d/%d:sample_rate=%d:sample_fmt=%s:channel_layout=%s", stream->time_base.num,
               stream->time_base.den, decoder->sample_rate, av_get_sample_fmt_name(decoder->sample_fmt), channel_layout);
      snprintf(name, sizeof name, "t%d", i);
      code = avfilter_graph_create_filter(&mix->sources[i], avfilter_get_by_name("abuffer"), name, arguments, NULL, mix->graph);
      AVFilterInOut *output = avfilter_inout_alloc();
      output->name = av_strdup(name);
      output->filter_ctx = mix->sources[i];
      output->next = outputs;
      outputs = output;
   }
   if (code >= 0) {
      inputs->name = av_strdup("out");
      inputs->filter_ctx = mix->sink;
      Str full;
      str_init(&full);
      str_printf(&full, "%s[out]", description.data);
      code = avfilter_graph_parse_ptr(mix->graph, full.data, &inputs, &outputs, NULL);
      str_free(&full);
   }
   if (code >= 0) code = avfilter_graph_config(mix->graph, NULL);
   avfilter_inout_free(&inputs);
   avfilter_inout_free(&outputs);
   str_free(&description);
   if (code < 0) {
      send_av_error(request, code, "Could not prepare the audio");
      audio_mix_close(mix);
      return false;
   }
   mix->packet = av_packet_alloc();
   mix->frame = av_frame_alloc();
   mix->output = av_frame_alloc();
   if (seconds > 0) {
      /* atrim drops the preroll; without it the first frame after the seek decodes without its predecessor. */
      int64_t target = mix->origin + (int64_t)(seconds * AV_TIME_BASE) - AUDIO_PREROLL_MS * 1000;
      if (!seek_by_picture(mix->format, target)) avformat_seek_file(mix->format, -1, INT64_MIN, target, target, 0);
   }
   return true;
}

static void push_decoded(AudioMix *mix, int i) {
   while (avcodec_receive_frame(mix->decoders[i], mix->frame) >= 0) {
      AVStream *stream = mix->format->streams[mix->tracks[i]];
      int64_t time = frame_time(mix->frame);
      if (time != AV_NOPTS_VALUE) mix->frame->pts = time - av_rescale_q(mix->origin, AV_TIME_BASE_Q, stream->time_base);
      if (av_buffersrc_add_frame_flags(mix->sources[i], mix->frame, AV_BUFFERSRC_FLAG_KEEP_REF) < 0) mix->ended = true;
      av_frame_unref(mix->frame);
   }
}

AVFrame *audio_mix_next(AudioMix *mix) {
   av_frame_unref(mix->output);
   while (!request_cancelled(mix->request)) {
      int code = av_buffersink_get_frame(mix->sink, mix->output);
      if (code >= 0) return mix->output;
      if (code == AVERROR_EOF || mix->ended) return NULL;
      code = read_packet(mix->format, mix->packet);
      if (code < 0) {
         /* Close every input once; the sink then drains what the mix still holds. */
         for (int i = 0; i < mix->count; i++) {
            avcodec_send_packet(mix->decoders[i], NULL);
            push_decoded(mix, i);
            if (av_buffersrc_add_frame(mix->sources[i], NULL) < 0) continue;
         }
         mix->ended = true;
         return av_buffersink_get_frame(mix->sink, mix->output) >= 0 ? mix->output : NULL;
      }
      for (int i = 0; i < mix->count; i++)
         if (mix->packet->stream_index == mix->tracks[i]) {
            avcodec_send_packet(mix->decoders[i], mix->packet);
            push_decoded(mix, i);
         }
      av_packet_unref(mix->packet);
   }
   return NULL;
}

void audio_mix_close(AudioMix *mix) {
   avfilter_graph_free(&mix->graph);
   for (int i = 0; i < mix->count; i++) avcodec_free_context(&mix->decoders[i]);
   av_frame_free(&mix->frame);
   av_frame_free(&mix->output);
   av_packet_free(&mix->packet);
   if (mix->format) avformat_close_input(&mix->format);
}
