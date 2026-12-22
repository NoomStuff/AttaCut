#pragma once
#include <libavfilter/avfilter.h>
#include "media.h"

/** Decodes one stream of a source, with seeks that always land on or before their target. */
/** Audio decoded ahead of a seek point so the first wanted frame decodes as it does in a continuous read. */
enum { AUDIO_PREROLL_MS = 250 };

typedef struct {
   Request *request;
   const char *path;
   AVFormatContext *format;
   AVStream *stream;
   int index;
   AVCodecContext *decoder;
   AVPacket *packet;
   AVFrame *frame;
   bool draining;
   bool finished;
   /** The last frame at or before the latest target, and the one decoded after it. */
   AVFrame *held;
   AVFrame *ahead;
   /** Frames shown before this that nothing else refers to are not decoded. */
   int64_t skip_before;
} FrameReader;

/** Opens the stream (`index` < 0 picks the primary video). Sends an error and returns false on failure. */
bool reader_open(FrameReader *reader, Request *request, const char *path, int index, int threads);
void reader_close(FrameReader *reader);
/** Positions the decoder so the next frames start at the keyframe at or before `pts`. */
void reader_seek(FrameReader *reader, int64_t pts);
/** The next decoded frame, owned by the reader until the following call; NULL at the end or on cancel. */
AVFrame *reader_next(FrameReader *reader);
/** Lets the decoder pass over frames no other frame refers to. Only H.264 marks those reliably. */
void skip_unreferenced(AVCodecContext *decoder, const AVPacket *packet, int64_t before);
/**
 * Decodes to the frame shown at `pts`, continuing from the previous target when that is closer than a keyframe: the last frame starting at or before it, or the first frame
 * when `pts` precedes every frame. The result is a new reference the caller frees.
 */
AVFrame *reader_frame_at(FrameReader *reader, int64_t pts);
/** Frame timestamp libav trusts most, in stream ticks. */
int64_t frame_time(const AVFrame *frame);

/** Filters that show a stream upright, the way players apply its display matrix. Empty for none. */
void rotation_filters(const AVStream *stream, char *out, size_t size);
bool is_hdr(const AVCodecParameters *parameters);
/** Tone maps PQ and HLG video to BT.709 SDR in `format`, or nothing for SDR input. */
void tonemap_filters(const AVCodecParameters *parameters, const char *format, char *out, size_t size);

typedef struct {
   AVFilterGraph *graph;
   AVFilterContext *source;
   AVFilterContext *sink;
} VideoGraph;

/** buffer -> chain -> buffersink for one decoder's frames. Sends an error and returns false on failure. */
bool video_graph_open(VideoGraph *graph, Request *request, const AVStream *stream, const AVCodecContext *decoder, const char *chain);
void video_graph_close(VideoGraph *graph);

/**
 * Decodes and mixes several audio tracks onto one clock. Each track is aligned to the output origin
 * before mixing, so tracks that start late stay in place.
 */
typedef struct {
   Request *request;
   AVFormatContext *format;
   int count;
   int tracks[32];
   AVCodecContext *decoders[32];
   AVFilterContext *sources[32];
   AVFilterGraph *graph;
   AVFilterContext *sink;
   AVPacket *packet;
   AVFrame *frame;
   AVFrame *output;
   int64_t origin;
   bool ended;
} AudioMix;

/**
 * Opens a mix of `tracks` from `seconds` (source time, relative to the container start) at `rate` Hz.
 * `layout` is an FFmpeg channel layout name for the output; `chain` is appended after the mix (may be empty).
 * Sends an error and returns false on failure.
 */
bool audio_mix_open(AudioMix *mix, Request *request, const char *path, const int *tracks, int count, double seconds, int rate, const char *layout,
                    const char *sample_format, const char *chain);
/** The next mixed frame, or NULL when the source ends or the request is cancelled. Owned by the mix. */
AVFrame *audio_mix_next(AudioMix *mix);
void audio_mix_close(AudioMix *mix);
/** The layout of the widest selected track, which keeps a mono input's gain through amix. */
void widest_layout(const AVFormatContext *format, const int *tracks, int count, char *out, size_t size);
