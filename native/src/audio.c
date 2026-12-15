#include <math.h>
#include <stdlib.h>
#include <string.h>
#include <libavfilter/buffersink.h>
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

/** Square-root scale so quiet audio stays visible. Anything under one 16-bit step is codec noise and draws as silence. */
static uint8_t level(double value) {
   double magnitude = fmin(fabs(value), 1);
   return magnitude < 1.0 / 32768 ? 0 : (uint8_t)lrint(sqrt(magnitude) * 255);
}

/** Collects samples into consecutive buckets and sends them in batches. Buckets no sample reached stay silent. */
typedef struct {
   WaveSegment *segment;
   Str out;
   int64_t current; /* bucket being filled, or -1 */
   int64_t next;    /* first bucket not yet written to `out` */
   int64_t sent;
   double low, high, squares;
   int filled;
   bool stopped;
} Peaks;

static void peaks_send(Peaks *peaks) {
   if (!peaks->out.length || peaks->stopped) return;
   Str meta;
   str_init(&meta);
   js_begin_object(&meta);
   js_key(&meta, "offset");
   js_int(&meta, peaks->segment->first + peaks->sent);
   js_end_object(&meta);
   if (!send_chunk(peaks->segment->request, &meta, peaks->out.data, peaks->out.length)) peaks->stopped = true;
   str_free(&meta);
   peaks->sent += (int64_t)peaks->out.length / 3;
   peaks->out.length = 0;
}

static void peaks_close(Peaks *peaks, int64_t until) {
   if (peaks->filled) {
      while (peaks->next < peaks->current) str_append(&peaks->out, "\0\0\0", 3), peaks->next++;
      uint8_t triple[3] = {level(peaks->low), level(peaks->high), level(sqrt(peaks->squares / peaks->filled))};
      str_append(&peaks->out, (const char *)triple, 3);
      peaks->next = peaks->current + 1;
      peaks->low = peaks->high = peaks->squares = 0;
      peaks->filled = 0;
   }
   while (peaks->next < until) str_append(&peaks->out, "\0\0\0", 3), peaks->next++;
   if (peaks->out.length >= 8192 * 3) peaks_send(peaks);
}

/** Adds one sample in [-1, 1]. Returns false once the segment's last bucket is complete. */
static inline bool peaks_add(Peaks *peaks, int64_t bucket, double value) {
   if (bucket < peaks->segment->first) return true;
   if (bucket >= peaks->segment->last) return false;
   if (bucket != peaks->current) {
      peaks_close(peaks, bucket);
      peaks->current = bucket;
   }
   if (value < peaks->low) peaks->low = value;
   if (value > peaks->high) peaks->high = value;
   peaks->squares += value * value;
   peaks->filled++;
   return true;
}

static void peaks_finish(Peaks *peaks) {
   if (!request_cancelled(peaks->segment->request)) {
      peaks_close(peaks, peaks->segment->last);
      peaks_send(peaks);
   }
   str_free(&peaks->out);
}

/**
 * One track with float samples, placed by timestamp at its own rate. Skipping the resampler and mixer
 * makes this several times cheaper than the mixed path, and most recordings take it.
 */
typedef enum { WAVE_DONE, WAVE_FAILED, WAVE_UNSUPPORTED } WaveOutcome;

static WaveOutcome wave_direct(WaveSegment *segment, Peaks *peaks) {
   FrameReader reader;
   if (!reader_open(&reader, segment->request, segment->path, segment->tracks[0], 1)) return WAVE_FAILED;
   const AVCodecContext *decoder = reader.decoder;
   if (decoder->sample_fmt != AV_SAMPLE_FMT_FLTP && decoder->sample_fmt != AV_SAMPLE_FMT_FLT) {
      reader_close(&reader);
      return WAVE_UNSUPPORTED;
   }
   const int sample_rate = decoder->sample_rate;
   const AVRational base = reader.stream->time_base;
   const int64_t origin = av_rescale_q(reader.format->start_time == AV_NOPTS_VALUE ? 0 : reader.format->start_time, AV_TIME_BASE_Q, base);
   /* Decoders need the frames before a seek point to rebuild it; samples ahead of the first bucket are skipped. */
   reader_seek(&reader, origin + av_rescale_q(segment->first, (AVRational){1, segment->rate}, base) - av_rescale_q(AUDIO_PREROLL_MS, (AVRational){1, 1000}, base));
   const int64_t rate = segment->rate;
   AVFrame *frame;
   bool going = true;
   int64_t next_sample = INT64_MIN;
   while (going && (frame = reader_next(&reader))) {
      const int channels = frame->ch_layout.nb_channels;
      const bool planar = frame->format == AV_SAMPLE_FMT_FLTP;
      int64_t time = frame_time(frame);
      if (time == AV_NOPTS_VALUE || channels <= 0 || frame->sample_rate != sample_rate || (!planar && frame->format != AV_SAMPLE_FMT_FLT)) continue;
      int64_t sample = av_rescale_q(time - origin, base, (AVRational){1, sample_rate});
      /* Matroska rounds timestamps to milliseconds: stay sample-continuous unless the source really skips. */
      if (next_sample != INT64_MIN && llabs(sample - next_sample) <= sample_rate / 500) sample = next_sample;
      next_sample = sample + frame->nb_samples;
      int64_t bucket = sample >= 0 ? sample * rate / sample_rate : -1;
      int64_t boundary = ((bucket + 1) * sample_rate + rate - 1) / rate;
      const float scale = 1.0f / (float)channels;
      for (int i = 0; going && i < frame->nb_samples; i++, sample++) {
         if (sample >= boundary) {
            bucket = sample * rate / sample_rate;
            boundary = ((bucket + 1) * sample_rate + rate - 1) / rate;
         }
         if (sample < 0) continue;
         float sum = 0;
         if (planar)
            for (int c = 0; c < channels; c++) sum += ((const float *)frame->extended_data[c])[i];
         else
            for (int c = 0; c < channels; c++) sum += ((const float *)frame->data[0])[i * channels + c];
         going = peaks_add(peaks, bucket, sum * scale) && !peaks->stopped;
      }
   }
   reader_close(&reader);
   return WAVE_DONE;
}

/** Several tracks, or samples that need conversion: mixed and resampled to one mono clock first. */
static bool wave_mixed(WaveSegment *segment, Peaks *peaks) {
   AudioMix mix;
   if (!audio_mix_open(&mix, segment->request, segment->path, segment->tracks, segment->count, (double)segment->first / segment->rate, 0, "", "flt", ""))
      return false;
   const int64_t sample_rate = av_buffersink_get_sample_rate(mix.sink), rate = segment->rate;
   const AVRational base = av_buffersink_get_time_base(mix.sink);
   int64_t index = segment->first * sample_rate / rate;
   AVFrame *frame;
   bool going = true;
   while (going && (frame = audio_mix_next(&mix))) {
      const float *samples = (const float *)frame->data[0];
      const int channels = frame->ch_layout.nb_channels;
      /* Place each frame by its timestamp, so the resampler's start-up delay cannot shift every bucket after it. */
      if (frame->pts != AV_NOPTS_VALUE) index = av_rescale_q(frame->pts, base, (AVRational){1, (int)sample_rate});
      for (int i = 0; going && i < frame->nb_samples; i++, index++) {
         float sum = 0;
         for (int c = 0; c < channels; c++) sum += samples[i * channels + c];
         going = peaks_add(peaks, index >= 0 ? index * rate / sample_rate : -1, sum / channels) && !peaks->stopped;
      }
   }
   audio_mix_close(&mix);
   return true;
}

static void *wave_segment(void *argument) {
   WaveSegment *segment = argument;
   lower_thread_priority();
   Peaks peaks = {.segment = segment, .current = -1, .next = segment->first};
   str_init(&peaks.out);
   WaveOutcome outcome = segment->count == 1 ? wave_direct(segment, &peaks) : WAVE_UNSUPPORTED;
   if (outcome == WAVE_UNSUPPORTED) outcome = wave_mixed(segment, &peaks) ? WAVE_DONE : WAVE_FAILED;
   if (outcome == WAVE_FAILED) {
      segment->failed = true;
      str_free(&peaks.out);
      return NULL;
   }
   /* The source ran out before the container's end: the rest is silence. */
   peaks_finish(&peaks);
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
   if (!path || !count || rate <= 0 || rate > 8000 || last <= first) return send_error(request, "Invalid waveform request");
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
static bool send_samples(Request *request, int64_t start, int channels, Str *samples) {
   Str meta;
   str_init(&meta);
   js_begin_object(&meta);
   js_key(&meta, "sample");
   js_int(&meta, start);
   js_key(&meta, "channels");
   js_int(&meta, channels);
   js_end_object(&meta);
   bool sent = send_chunk(request, &meta, samples->data, samples->length);
   str_free(&meta);
   samples->length = 0;
   return sent;
}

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
         bool sent = send_samples(request, pending_start, channels, &pending);
         pending_start = written;
         if (!sent) break;
      }
   }
   if (pending.length && !request_cancelled(request)) send_samples(request, pending_start, channels, &pending);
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
