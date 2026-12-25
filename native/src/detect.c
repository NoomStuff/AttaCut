#include <math.h>
#include <string.h>
#include <libavfilter/buffersink.h>
#include <libavfilter/buffersrc.h>
#include <libavutil/avstring.h>
#include "decode.h"

/* What a video event means to the client. */
enum { EVENT_CUT, EVENT_BLACK_START, EVENT_BLACK_END };
enum { MOST_PARTS = 8, SILENCE_BLOCK = 64 };

typedef struct {
   Request *request;
   const char *path;
   int threads;
   int64_t first, last;
   Str events; /* [kind, timestamp, score] as doubles */
   bool failed;
} Part;

static void add_event(Part *part, int kind, int64_t time, double score) {
   const double event[3] = {kind, (double)time, score};
   str_append(&part->events, (const char *)event, sizeof event);
}

static void add_frame(Part *part, const AVFrame *frame) {
   if (frame->pts < part->first || frame->pts >= part->last) return;
   const AVDictionaryEntry *score = av_dict_get(frame->metadata, "lavfi.scd.score", NULL, 0);
   double value = score ? strtod(score->value, NULL) : 0;
   /* Thresholds start at 1, and most frames score close to 0. */
   if (value >= 1) add_event(part, EVENT_CUT, frame->pts, value);
   if (av_dict_get(frame->metadata, "lavfi.black_start", NULL, 0)) add_event(part, EVENT_BLACK_START, frame->pts, 0);
   if (av_dict_get(frame->metadata, "lavfi.black_end", NULL, 0)) add_event(part, EVENT_BLACK_END, frame->pts, 0);
}

/** Runs the filters over the part. False when too few frames led into it to score its first ones. */
static bool scan_frames(Part *part, FrameReader *reader, int64_t from, bool from_start) {
   VideoGraph graph = {0};
   AVFrame *output = av_frame_alloc();
   int lead = 0;
   bool ended = false;
   part->events.length = 0;
   reader_seek(reader, from);
   while (!ended) {
      AVFrame *frame = reader_next(reader);
      if (frame) frame->pts = frame_time(frame);
      if (frame && frame->pts < part->first) lead++;
      ended = !frame || frame->pts >= part->last;
      if (!ended && lead < 2 && !from_start && frame->pts >= part->first) break;
      if (!graph.graph) {
         if (ended) break;
         if (!video_graph_open(&graph, part->request, reader->stream, reader->decoder,
                               "scale=w='min(320,iw)':h='min(320,ih)':force_original_aspect_ratio=decrease,scdet=threshold=100,blackdetect=d=0")) {
            part->failed = true;
            break;
         }
      }
      if (av_buffersrc_add_frame(graph.source, frame) < 0) break;
      while (av_buffersink_get_frame(graph.sink, output) >= 0) {
         add_frame(part, output);
         av_frame_unref(output);
      }
   }
   av_frame_free(&output);
   video_graph_close(&graph);
   return from_start || lead >= 2 || part->failed || request_cancelled(part->request);
}

static void *scan_part(void *data) {
   Part *part = data;
   lower_thread_priority();
   FrameReader reader;
   if (!reader_open(&reader, part->request, part->path, -1, part->threads)) {
      part->failed = true;
      return NULL;
   }
   int64_t second = av_rescale_q(1, (AVRational){1, 1}, reader.stream->time_base);
   int64_t start = known_time(reader.stream->start_time);
   for (int64_t back = second;; back *= 4) {
      /* A frame scores against the two before it, and black that began earlier must be known. */
      bool from_start = part->first == INT64_MIN || part->first - back <= start;
      if (scan_frames(part, &reader, from_start ? start : part->first - back, from_start)) break;
   }
   reader_close(&reader);
   return NULL;
}

/** Splits the video at keyframes, so no part decodes frames another part already covers. */
static int split_video(Request *request, const char *path, Part *parts, int most) {
   int64_t bounds[MOST_PARTS + 1] = {INT64_MIN};
   int count = 1;
   SourceIndex *index = index_acquire(request, path);
   if (!index) return 0;
   const PacketTable *frames = &index->frames;
   /* Below about ten seconds each, starting a part costs more than it saves. */
   int wanted = (int)FFMIN((size_t)most, frames->count / 600 + 1);
   for (int i = 1; i < wanted; i++) {
      size_t at = frames->count * (size_t)i / (size_t)wanted;
      while (at < frames->count && !frames->key[at]) at++;
      if (at < frames->count && frames->pts[at] > bounds[count - 1]) bounds[count++] = frames->pts[at];
   }
   index_release(index);
   bounds[count] = INT64_MAX;
   for (int i = 0; i < count; i++) {
      parts[i] = (Part){.request = request, .path = path, .threads = FFMAX(1, most / count), .first = bounds[i], .last = bounds[i + 1]};
      str_init(&parts[i].events);
   }
   return count;
}

/**
 * Every possible scene cut with its score, and where black starts and ends, from one pass over the primary video.
 * The client picks a sensitivity from the scores, so changing it never decodes again.
 */
static void scan_video(Request *request, const char *path) {
   Part parts[MOST_PARTS];
   pthread_t workers[MOST_PARTS];
   bool threaded[MOST_PARTS] = {0};
   int count = split_video(request, path, parts, av_clip(processors() / 2, 1, MOST_PARTS));
   if (!count) return;
   for (int i = 1; i < count; i++) threaded[i] = !pthread_create(&workers[i], NULL, scan_part, &parts[i]);
   for (int i = 0; i < count; i++)
      if (!threaded[i]) scan_part(&parts[i]);
   bool failed = false;
   for (int i = 0; i < count; i++) {
      if (threaded[i]) pthread_join(workers[i], NULL);
      failed |= parts[i].failed;
      if (!failed && !request_cancelled(request)) send_chunk(request, NULL, parts[i].events.data, parts[i].events.length);
      str_free(&parts[i].events);
   }
   if (request_cancelled(request)) return send_error(request, "Cancelled");
   if (!failed) send_result(request, NULL);
}

/**
 * The loudest sample of any channel in every block of one audio track, from the container start. The client finds
 * silence in it at any level and length.
 */
static void scan_silence(Request *request, const char *path, int track) {
   AudioMix mix;
   lower_thread_priority();
   if (!audio_mix_open(&mix, request, path, &track, 1, 0, 0, "", "fltp", "")) return;
   int rate = av_buffersink_get_sample_rate(mix.sink);
   Str peaks;
   str_init(&peaks);
   float peak = 0;
   int filled = 0;
   int64_t samples = 0;
   AVFrame *frame;
   while ((frame = audio_mix_next(&mix))) {
      samples += frame->nb_samples;
      for (int at = 0; at < frame->nb_samples;) {
         int count = FFMIN(SILENCE_BLOCK - filled, frame->nb_samples - at);
         for (int c = 0; c < frame->ch_layout.nb_channels; c++) {
            const float *values = (const float *)frame->extended_data[c] + at;
            for (int i = 0; i < count; i++) peak = FFMAX(peak, fabsf(values[i]));
         }
         at += count;
         filled += count;
         if (filled == SILENCE_BLOCK) {
            str_append(&peaks, (const char *)&peak, sizeof peak);
            peak = 0;
            filled = 0;
         }
      }
   }
   if (filled) str_append(&peaks, (const char *)&peak, sizeof peak);
   audio_mix_close(&mix);
   if (request_cancelled(request)) send_error(request, "Cancelled");
   else {
      Str json;
      str_init(&json);
      js_begin_object(&json);
      js_key(&json, "blockSeconds");
      js_number(&json, (double)SILENCE_BLOCK / rate);
      js_key(&json, "seconds");
      js_number(&json, (double)samples / rate);
      js_end_object(&json);
      send_chunk(request, NULL, peaks.data, peaks.length);
      send_result(request, &json);
      str_free(&json);
   }
   str_free(&peaks);
}

/** Every frame of the primary video from `from` on as [timestamp as a double, 32x32 RGB pixels], upright and squashed to fit. */
static void scan_tail(Request *request, const char *path, int64_t from) {
   FrameReader reader;
   lower_thread_priority();
   if (!reader_open(&reader, request, path, -1, av_clip(processors() / 2, 1, MOST_PARTS))) return;
   VideoGraph graph = {0};
   AVFrame *output = av_frame_alloc();
   Str frames;
   str_init(&frames);
   bool failed = false;
   reader.skip_before = from;
   reader_seek(&reader, from);
   for (AVFrame *frame; !failed && (frame = reader_next(&reader));) {
      double time = (double)frame_time(frame);
      if (time < (double)from) continue;
      if (!graph.graph) {
         char chain[128];
         rotation_filters(reader.stream, chain, sizeof chain);
         av_strlcat(chain, "scale=32:32:flags=area,format=rgb24", sizeof chain);
         if (!video_graph_open(&graph, request, reader.stream, reader.decoder, chain)) {
            failed = true;
            break;
         }
      }
      if (av_buffersrc_add_frame(graph.source, frame) < 0) break;
      while (av_buffersink_get_frame(graph.sink, output) >= 0) {
         str_append(&frames, (const char *)&time, sizeof time);
         for (int y = 0; y < output->height; y++) str_append(&frames, (const char *)output->data[0] + y * output->linesize[0], (size_t)output->width * 3);
         av_frame_unref(output);
      }
   }
   av_frame_free(&output);
   video_graph_close(&graph);
   reader_close(&reader);
   if (request_cancelled(request)) send_error(request, "Cancelled");
   else if (!failed) {
      send_chunk(request, NULL, frames.data, frames.length);
      send_result(request, NULL);
   }
   str_free(&frames);
}

void op_detect(Request *request) {
   const char *path = json_string(request->args, "path");
   const char *kind = json_string(request->args, "kind");
   if (!path || !kind) return send_error(request, "Invalid detection request");
   if (!strcmp(kind, "video")) scan_video(request, path);
   else if (!strcmp(kind, "silence")) scan_silence(request, path, (int)json_int(request->args, "track", -1));
   else if (!strcmp(kind, "tail")) scan_tail(request, path, json_int(request->args, "from", 0));
   else send_error(request, "Unknown detection %s", kind);
}
