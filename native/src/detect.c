#include <math.h>
#include <string.h>
#include <libavfilter/buffersink.h>
#include <libavfilter/buffersrc.h>
#include "decode.h"

typedef struct {
   Str events;
   int count;
   bool overflow;
} Events;

static void add_event(Events *events, const char *kind, double value) {
   if (events->count >= 20000) {
      events->overflow = true;
      return;
   }
   js_begin_array(&events->events);
   js_string(&events->events, kind);
   js_number(&events->events, value);
   js_end_array(&events->events);
   events->count++;
}

static void finish(Request *request, Events *events) {
   if (request_cancelled(request)) send_error(request, "Cancelled");
   else if (events->overflow) send_error(request, "Too many parts found. Change the settings and scan again.");
   else {
      Str json;
      str_init(&json);
      js_begin_object(&json);
      js_key(&json, "events");
      js_begin_array(&json);
      if (events->events.data) str_append(&json, events->events.data, events->events.length);
      js_end_array(&json);
      js_end_object(&json);
      send_result(request, &json);
      str_free(&json);
   }
   str_free(&events->events);
}

/** Scene cuts or black frames of the primary video, as frame timestamps in its ticks. */
static void scan_video(Request *request, const char *path, bool scenes, double threshold) {
   FrameReader reader;
   if (!reader_open(&reader, request, path, -1, 2)) return;
   lower_thread_priority();
   char chain[256];
   snprintf(chain, sizeof chain, "scale=w='min(320,iw)':h='min(320,ih)':force_original_aspect_ratio=decrease,%s",
            scenes ? "" : "blackdetect=d=0");
   if (scenes) {
      size_t length = strlen(chain);
      snprintf(chain + length, sizeof chain - length, "scdet=threshold=%.3f:sc_pass=1", threshold);
   }
   VideoGraph graph;
   bool graph_ready = false;
   Events events = {0};
   str_init(&events.events);
   events.events.comma = false;
   AVFrame *output = av_frame_alloc();
   int64_t duration = reader.stream->duration != AV_NOPTS_VALUE ? reader.stream->duration
                                                               : av_rescale_q(reader.format->duration, AV_TIME_BASE_Q, reader.stream->time_base);
   int64_t start = reader.stream->start_time == AV_NOPTS_VALUE ? 0 : reader.stream->start_time;
   int64_t reported = 0;
   reader_seek(&reader, start);
   AVFrame *frame;
   bool ended = false;
   while (!ended) {
      frame = reader_next(&reader);
      if (frame && !graph_ready) {
         if (!video_graph_open(&graph, request, reader.stream, reader.decoder, chain)) break;
         graph_ready = true;
      }
      if (!graph_ready) break;
      if (frame) {
         frame->pts = frame_time(frame);
         if (av_buffersrc_add_frame(graph.source, frame) < 0) break;
         if (duration > 0 && frame->pts - start - reported > duration / 100) {
            reported = frame->pts - start;
            send_progress(request, (double)reported / duration, NULL);
         }
      } else {
         ended = true;
         if (av_buffersrc_add_frame(graph.source, NULL) < 0) break;
      }
      while (av_buffersink_get_frame(graph.sink, output) >= 0) {
         if (scenes) add_event(&events, "cut", (double)output->pts);
         else {
            if (av_dict_get(output->metadata, "lavfi.black_start", NULL, 0)) add_event(&events, "start", (double)output->pts);
            if (av_dict_get(output->metadata, "lavfi.black_end", NULL, 0)) add_event(&events, "end", (double)output->pts);
         }
         av_frame_unref(output);
      }
      if (events.overflow) break;
   }
   av_frame_free(&output);
   if (graph_ready) video_graph_close(&graph);
   reader_close(&reader);
   finish(request, &events);
}

/**
 * Silent stretches of one audio track: every channel below `noise` dB for at least `minimum` seconds.
 * Times are source seconds from the container start, at full precision.
 */
static void scan_silence(Request *request, const char *path, int track, double noise, double minimum) {
   AVFormatContext *format = open_source(request, path);
   if (!format) return;
   if (track < 0 || track >= (int)format->nb_streams || format->streams[track]->codecpar->codec_type != AVMEDIA_TYPE_AUDIO) {
      avformat_close_input(&format);
      return send_error(request, "This video has no audio to scan.");
   }
   int rate = format->streams[track]->codecpar->sample_rate;
   double total = format->duration > 0 ? (double)format->duration / AV_TIME_BASE : 0;
   avformat_close_input(&format);
   lower_thread_priority();
   AudioMix mix;
   if (!audio_mix_open(&mix, request, path, &track, 1, 0, rate > 0 ? rate : 48000, "", "fltp", "")) return;
   rate = rate > 0 ? rate : 48000;
   const float threshold = (float)pow(10, noise / 20);
   Events events = {0};
   str_init(&events.events);
   int64_t position = 0, run_start = -1, reported = 0;
   AVFrame *frame;
   while ((frame = audio_mix_next(&mix)) && !events.overflow) {
      int channels = frame->ch_layout.nb_channels;
      for (int i = 0; i < frame->nb_samples; i++, position++) {
         bool quiet = true;
         for (int c = 0; c < channels && quiet; c++) quiet = fabsf(((const float *)frame->extended_data[c])[i]) < threshold;
         if (quiet && run_start < 0) run_start = position;
         else if (!quiet && run_start >= 0) {
            if (position - run_start >= minimum * rate) {
               add_event(&events, "start", (double)run_start / rate);
               add_event(&events, "end", (double)position / rate);
            }
            run_start = -1;
         }
      }
      if (total > 0 && position - reported > total * rate / 100) {
         reported = position;
         send_progress(request, (double)position / (total * rate), NULL);
      }
   }
   /* Silence that runs to the end of the file has no end sample. */
   if (run_start >= 0 && position - run_start >= minimum * rate && !request_cancelled(request)) add_event(&events, "start", (double)run_start / rate);
   audio_mix_close(&mix);
   finish(request, &events);
}

void op_detect(Request *request) {
   const char *path = json_string(request->args, "path");
   const char *kind = json_string(request->args, "kind");
   if (!path || !kind) return send_error(request, "Invalid detection request");
   if (!strcmp(kind, "scenes")) scan_video(request, path, true, json_number(request->args, "threshold", 10));
   else if (!strcmp(kind, "black")) scan_video(request, path, false, 0);
   else if (!strcmp(kind, "silence"))
      scan_silence(request, path, (int)json_int(request->args, "track", -1), json_number(request->args, "noise", -50), json_number(request->args, "minimum", 1));
   else send_error(request, "Unknown detection %s", kind);
}
