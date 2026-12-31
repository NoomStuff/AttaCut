#pragma once
#include <libavcodec/avcodec.h>
#include <libavformat/avformat.h>
#include "core.h"

/**
 * Opens a source the way every operation reads it, so timestamps always agree:
 * generated PTS where the container lacks them, interruptible by the request.
 * Returns NULL after sending an error.
 */
AVFormatContext *open_source(Request *request, const char *path);
/** Like open_source for a file that opened before. Reports nothing when it fails. */
AVFormatContext *reopen_source(Request *request, const char *path);
/**
 * Like open_source for reading stored packets only. Containers that describe their streams up front skip the probe,
 * which decodes pictures and takes about 100 ms on 1440p H.264.
 */
AVFormatContext *open_packets(Request *request, const char *path);
/** av_read_frame with a display time for every packet the container can tell one for. */
int read_packet(AVFormatContext *format, AVPacket *packet);
/** The main picture: the first video stream that is not cover art, or -1. */
int primary_video_index(const AVFormatContext *format);
/** Reads one stream and has the demuxer drop the rest. */
void read_only(AVFormatContext *format, int index);
/** Seeks so the next packet read is the stream's first. Returns true when it rewound by bytes. */
bool seek_start(AVFormatContext *format, int index);
/**
 * Seeks sound in Matroska to a keyframe at least a second before `time` (in AV_TIME_BASE units), which covers sound stored
 * ahead of its pictures. Matroska lists only pictures as seek points, so a seek by sound reads the file up to its target.
 * False where that doesn't apply: seek the normal way.
 */
bool seek_by_picture(AVFormatContext *format, int64_t time);
/** Opens a decoder for a stream. `threads` 0 lets libav choose. */
AVCodecContext *open_decoder(const AVStream *stream, int threads, int *error);
/** Steps through the NAL units of a start-code stream from `*at`, leaving out their start codes and zero padding. */
bool next_nal(const uint8_t *data, size_t size, size_t *at, const uint8_t **nal, size_t *length);
/** A container's start time, or 0 where it has none. */
static inline int64_t known_time(int64_t time) { return time == AV_NOPTS_VALUE ? 0 : time; }
static inline bool is_interlaced(const AVCodecParameters *p) { return p->field_order != AV_FIELD_UNKNOWN && p->field_order != AV_FIELD_PROGRESSIVE; }
/** Seconds for a timestamp in a stream's time base. */
double ticks_seconds(int64_t ticks, AVRational base);

/** A sorted table of the primary video's packets in presentation order. */
typedef struct {
   int64_t *pts;
   int64_t *dts;
   int32_t *duration;
   uint8_t *key;
   size_t count;
   size_t capacity;
} PacketTable;

void table_init(PacketTable *table);
void table_free(PacketTable *table);
void table_push(PacketTable *table, int64_t pts, int64_t dts, int64_t duration, bool key);
/** Sorts by presentation time and drops duplicate timestamps. */
void table_sort(PacketTable *table);
void table_sort_values(int64_t *values, size_t count);
/** How many of the sorted values are below `target`. */
size_t lower_bound(const int64_t *values, size_t count, int64_t target);
/**
 * Every frame of the `ordinal`th Matroska video track from block headers, without reading payloads. Decode times are
 * synthesized from `delay` reorder frames. False for laced or malformed files, which need a full demux.
 */
bool mkv_frames(const char *path, int ordinal, int delay, int64_t frame_duration, PacketTable *out);

typedef struct SourceIndex {
   char *path;
   int64_t size;
   int64_t modified;
   int stream;
   PacketTable frames;
   /** Frames an MP4 edit list hides before the first visible one, from the last hidden keyframe on. */
   PacketTable lead;
   /** Frames an MP4 edit list hides after the last visible one, up to the first hidden keyframe. */
   PacketTable tail;
   /** Read from an MP4 header, which says how long its frames are. */
   bool listed;
   /** Read ahead by a probe, and nothing asked for it yet. */
   bool spare;
   /** Built. Until then the entry only stops other requests from starting the same work. */
   bool ready;
   /** Read from one end of the file to the other just now, so the client keeps the table for the next time. */
   bool scanned;
   int users;
   struct SourceIndex *next;
} SourceIndex;

/**
 * Index of the primary video's frames. MP4-family tables are read from the header without touching
 * sample data; other containers are scanned once and cached for the process lifetime. NULL after an error.
 */
SourceIndex *index_acquire(Request *request, const char *path);
void index_release(SourceIndex *index);
/** Reads the frames an MP4 header lists, on a thread of its own while the file opens. NULL when they are known or not simply listed. */
void *read_header(void *path);
/**
 * Keeps what read_header returned for the request that asks for the index next. Returns where the last visible frame of the
 * file ends in its own ticks, or AV_NOPTS_VALUE when its header does not tell.
 */
int64_t keep_header(const char *path, int stream, SourceIndex *header);
/** Packets between two presentation times, read by seeking; uses the index when it is built. */
bool read_window(Request *request, const char *path, int stream, int64_t from, int64_t to, PacketTable *out);

/** Writes an int64 table as little-endian doubles, which JavaScript reads as a Float64Array. */
void write_doubles(Str *out, const int64_t *values, size_t count);
/** Base64 for small binary values embedded in JSON. */
void js_base64(Str *s, const uint8_t *data, size_t length);
/** The codec string WebCodecs expects for a stream, or empty when no mapping exists. */
void webcodecs_codec(const AVStream *stream, char *out, size_t size);

#include <stdio.h>
/** fopen for UTF-8 paths on every platform. */
FILE *open_file(const char *path, const char *mode);
/** Size and modification time, so cached work is dropped when a file changes. */
bool file_identity(const char *path, int64_t *size, int64_t *modified);
