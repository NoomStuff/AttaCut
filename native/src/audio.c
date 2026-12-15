#include <math.h>
#include <stdlib.h>
#include <string.h>
#include "decode.h"
#ifndef _WIN32
#include <unistd.h>
#endif

static int read_tracks(const Json *args, int *tracks) {
   const Json *list = json_get(args, "tracks");
   int count = 0;
   for (const Json *item = list ? list->child : NULL; item && count < 32; item = item->next)
      if (item->type == JSON_NUMBER) tracks[count++] = (int)item->number;
   return count;
}

static int processors(void) {
#ifdef _WIN32
   const char *value = getenv("NUMBER_OF_PROCESSORS");
   return value ? atoi(value) : 2;
#else
   long count = sysconf(_SC_NPROCESSORS_ONLN);
   return count > 0 ? (int)count : 2;
#endif
}

enum { WAVE_RATE = 16000 };

typedef struct {
   Request *request;
   const char *path;
   const int *tracks;
   int count;
   int rate;
   int64_t first;
   int64_t last;
   bool failed;
} WaveSegment;

static uint8_t level(int value) { return (uint8_t)lrint(sqrt(fabs((double)value) / 32768.0) * 255); }

/** Peaks for buckets [first, last): min, max and RMS per bucket, scaled for display. */
static void *wave_segment(void *argument) {
   WaveSegment *segment = argument;
   lower_thread_priority();
   AudioMix mix;
   if (!audio_mix_open(&mix, segment->request, segment->path, segment->tracks, segment->count, (double)segment->first / segment->rate, WAVE_RATE,
                       "mono", "s16", "")) {
      segment->failed = true;
      return NULL;
   }
   const int per_bucket = WAVE_RATE / segment->rate;
   const int64_t buckets = segment->last - segment->first;
   Str peaks;
   str_init(&peaks);
   int64_t bucket = 0, sent = 0;
   int low = 0, high = 0, filled = 0;
   double squares = 0;
   const int batch = 8192;
   AVFrame *frame;
   bool done = false;
   while (!done && (frame = audio_mix_next(&mix))) {
      const int16_t *samples = (const int16_t *)frame->data[0];
      for (int i = 0; i < frame->nb_samples; i++) {
         int value = samples[i];
         if (value < low) low = value;
         if (value > high) high = value;
         squares += (double)value * value;
         if (++filled < per_bucket) continue;
         uint8_t triple[3] = {level(low), level(high), level(sqrt(squares / filled))};
         str_append(&peaks, (const char *)triple, 3);
         low = high = filled = 0;
         squares = 0;
         if (++bucket >= buckets) {
            done = true;
            break;
         }
      }
      if (peaks.length >= (size_t)batch * 3 || (done && peaks.length)) {
         Str meta;
         str_init(&meta);
         js_begin_object(&meta);
         js_key(&meta, "offset");
         js_int(&meta, segment->first + sent);
         js_end_object(&meta);
         if (!send_chunk(segment->request, &meta, peaks.data, peaks.length)) done = true;
         sent += (int64_t)peaks.length / 3;
         peaks.length = 0;
         str_free(&meta);
      }
   }
   /* The source ran out before the container's end: the rest is silence. */
   if (!request_cancelled(segment->request) && sent + (int64_t)peaks.length / 3 < buckets) {
      if (filled) {
         uint8_t triple[3] = {level(low), level(high), level(sqrt(squares / filled))};
         str_append(&peaks, (const char *)triple, 3);
      }
      while (sent + (int64_t)peaks.length / 3 < buckets) str_append(&peaks, "\0\0\0", 3);
   }
   if (peaks.length && !request_cancelled(segment->request)) {
      Str meta;
      str_init(&meta);
      js_begin_object(&meta);
      js_key(&meta, "offset");
      js_int(&meta, segment->first + sent);
      js_end_object(&meta);
      send_chunk(segment->request, &meta, peaks.data, peaks.length);
      str_free(&meta);
   }
   str_free(&peaks);
   audio_mix_close(&mix);
   return NULL;
}

/**
 * Waveform peaks for buckets [first, last) at `rate` buckets per second. Long ranges split across threads,
 * each decoding its own part of the file, so a recording's waveform arrives in a fraction of its decode time.
 */
void op_waveform(Request *request) {
   const char *path = json_string(request->args, "path");
   int tracks[32];
   int count = read_tracks(request->args, tracks);
   int rate = (int)json_int(request->args, "rate", 1000);
   int64_t first = json_int(request->args, "first", 0), last = json_int(request->args, "last", 0);
   if (!path || !count || rate <= 0 || WAVE_RATE % rate || last <= first) return send_error(request, "Invalid waveform request");
   int threads = (int)json_int(request->args, "threads", 0);
   if (threads <= 0) threads = processors() / 2;
   int64_t minimum = (int64_t)rate * 120;
   int parts = (int)((last - first) / minimum);
   if (parts > threads) parts = threads;
   if (parts > 8) parts = 8;
   if (parts < 1) parts = 1;
   WaveSegment segments[8];
   pthread_t workers[8];
   for (int i = 0; i < parts; i++) {
      segments[i] = (WaveSegment){request, path, tracks, count, rate, first + (last - first) * i / parts, first + (last - first) * (i + 1) / parts, false};
      if (parts == 1 || pthread_create(&workers[i], NULL, wave_segment, &segments[i])) {
         wave_segment(&segments[i]);
         workers[i] = 0;
      }
   }
   bool failed = false;
   for (int i = 0; i < parts; i++) {
      if (parts > 1 && workers[i]) pthread_join(workers[i], NULL);
      failed |= segments[i].failed;
   }
   if (failed) return;
   if (request_cancelled(request)) return send_error(request, "Cancelled");
   Str json;
   str_init(&json);
   js_begin_object(&json);
   js_key(&json, "rate");
   js_int(&json, rate);
   js_key(&json, "buckets");
   js_int(&json, last - first);
   js_end_object(&json);
   send_result(request, &json);
   str_free(&json);
}

/**
 * Mixed PCM from `seconds` on, as interleaved samples at `rate` Hz. `length` bounds the read in seconds
 * (0 reads to the end); `tempo` changes speed without changing pitch, for playback faster or slower than 1x.
 */
void op_pcm(Request *request) {
   const char *path = json_string(request->args, "path");
   int tracks[32];
   int count = read_tracks(request->args, tracks);
   if (!path || !count) return send_error(request, "Invalid audio request");
   double seconds = json_number(request->args, "seconds", 0);
   double length = json_number(request->args, "length", 0);
   int rate = (int)json_int(request->args, "rate", 48000);
   const char *layout = json_string(request->args, "layout");
   const char *sample_format = json_string(request->args, "sampleFormat");
   double tempo = json_number(request->args, "tempo", 1);
   char chain[128] = "";
   if (fabs(tempo - 1) > 1e-6) {
      if (tempo < 0.25 || tempo > 4) return send_error(request, "Unsupported speed");
      /* Tempo runs on the trimmed audio, so the start stays exactly at `seconds`. atempo stops at 0.5, so slower speeds take two. */
      if (tempo < 0.5) snprintf(chain, sizeof chain, "asetpts=PTS-STARTPTS,atempo=%.6f,atempo=%.6f,", sqrt(tempo), sqrt(tempo));
      else snprintf(chain, sizeof chain, "asetpts=PTS-STARTPTS,atempo=%.6f,", tempo);
   }
   AudioMix mix;
   if (!audio_mix_open(&mix, request, path, tracks, count, seconds, rate, layout ? layout : "stereo", sample_format ? sample_format : "flt", chain)) return;
   int channels = 0;
   int bytes_per_sample = 0;
   int64_t limit = length > 0 ? llround(length / tempo * rate) : INT64_MAX;
   int64_t written = 0;
   Str pending;
   str_init(&pending);
   int64_t pending_start = 0;
   AVFrame *frame;
   while (written < limit && (frame = audio_mix_next(&mix))) {
      channels = frame->ch_layout.nb_channels;
      bytes_per_sample = av_get_bytes_per_sample((enum AVSampleFormat)frame->format);
      int64_t take = frame->nb_samples;
      if (written + take > limit) take = limit - written;
      str_append(&pending, (const char *)frame->data[0], (size_t)(take * channels * bytes_per_sample));
      written += take;
      /* About a tenth of a second per chunk keeps latency low without flooding the pipe. */
      if (pending.length >= (size_t)(rate / 10) * channels * bytes_per_sample || written >= limit) {
         Str meta;
         str_init(&meta);
         js_begin_object(&meta);
         js_key(&meta, "sample");
         js_int(&meta, pending_start);
         js_key(&meta, "channels");
         js_int(&meta, channels);
         js_end_object(&meta);
         bool sent = send_chunk(request, &meta, pending.data, pending.length);
         str_free(&meta);
         pending_start = written;
         pending.length = 0;
         if (!sent) break;
      }
   }
   if (pending.length && !request_cancelled(request)) {
      Str meta;
      str_init(&meta);
      js_begin_object(&meta);
      js_key(&meta, "sample");
      js_int(&meta, pending_start);
      js_key(&meta, "channels");
      js_int(&meta, channels);
      js_end_object(&meta);
      send_chunk(request, &meta, pending.data, pending.length);
      str_free(&meta);
   }
   str_free(&pending);
   audio_mix_close(&mix);
   if (request_cancelled(request)) return send_error(request, "Cancelled");
   Str json;
   str_init(&json);
   js_begin_object(&json);
   js_key(&json, "samples");
   js_int(&json, written);
   js_key(&json, "rate");
   js_int(&json, rate);
   js_end_object(&json);
   send_result(request, &json);
   str_free(&json);
}
