#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "media.h"

/*
 * Matroska frame index from block headers alone. A demuxer reads every payload to hand out
 * packets; this reads a few bytes per block and skips the rest, so a long recording indexes
 * at the speed of its headers instead of its bitrate.
 */

enum {
   ID_SEGMENT = 0x18538067,
   ID_CLUSTER = 0x1F43B675,
   ID_TIMESTAMP = 0xE7,
   ID_SIMPLE_BLOCK = 0xA3,
   ID_BLOCK_GROUP = 0xA0,
   ID_BLOCK = 0xA1,
   ID_REFERENCE = 0xFB,
   ID_BLOCK_DURATION = 0x9B,
   ID_TRACKS = 0x1654AE6B,
   ID_TRACK_ENTRY = 0xAE,
   ID_TRACK_NUMBER = 0xD7,
   ID_TRACK_TYPE = 0x83,
};
enum { TRACK_VIDEO = 1 };
#define UNKNOWN_SIZE INT64_MAX

typedef struct {
   FILE *file;
   int64_t length;
   unsigned char buffer[1 << 12];
   int64_t start; /* file offset of buffer[0] */
   size_t filled;
} Reader;

/** Copies `count` bytes at `offset`, refilling the buffer only when they are not already in it. */
static bool read_at(Reader *reader, int64_t offset, void *out, size_t count) {
   if (offset < reader->start || offset + (int64_t)count > reader->start + (int64_t)reader->filled) {
      if (fseeko(reader->file, offset, SEEK_SET)) return false;
      reader->start = offset;
      reader->filled = fread(reader->buffer, 1, sizeof reader->buffer, reader->file);
      if (reader->filled < count) return false;
   }
   memcpy(out, reader->buffer + (offset - reader->start), count);
   return true;
}

/** An EBML variable-length integer. Ids keep their marker bit; sizes drop it, and all ones means unknown. */
static bool read_vint(Reader *reader, int64_t *offset, bool keep_marker, int64_t *value) {
   unsigned char first;
   if (!read_at(reader, *offset, &first, 1) || !first) return false;
   int length = 1;
   while (!(first & (0x80 >> (length - 1)))) length++;
   unsigned char bytes[8];
   if (!read_at(reader, *offset, bytes, (size_t)length)) return false;
   uint64_t result = keep_marker ? first : first & (0xFF >> length);
   bool all_ones = (first & (0xFF >> length)) == (0xFF >> length);
   for (int i = 1; i < length; i++) {
      result = result << 8 | bytes[i];
      all_ones = all_ones && bytes[i] == 0xFF;
   }
   *offset += length;
   *value = !keep_marker && all_ones ? UNKNOWN_SIZE : (int64_t)result;
   return true;
}

static bool read_uint(Reader *reader, int64_t offset, int64_t size, int64_t *value) {
   unsigned char bytes[8];
   if (size < 0 || size > 8 || !read_at(reader, offset, bytes, (size_t)size)) return false;
   uint64_t result = 0;
   for (int i = 0; i < size; i++) result = result << 8 | bytes[i];
   *value = (int64_t)result;
   return true;
}

typedef struct {
   int64_t track;
   int64_t cluster_time;
   PacketTable *out;
   bool laced;
} Scan;

/** Reads one block header. Returns false only on a malformed block. */
static bool block(Reader *reader, int64_t offset, int64_t size, bool simple, bool referenced, int64_t duration, Scan *scan) {
   int64_t at = offset, track;
   if (!read_vint(reader, &at, false, &track)) return false;
   if (track != scan->track) return true;
   unsigned char header[3];
   if (at + 3 > offset + size || !read_at(reader, at, header, 3)) return false;
   if (header[2] & 0x06) scan->laced = true;
   int16_t relative = (int16_t)(header[0] << 8 | header[1]);
   bool key = simple ? header[2] & 0x80 : !referenced;
   int64_t pts = scan->cluster_time + relative;
   table_push(scan->out, pts, pts, duration, key);
   return true;
}

/** Parses a BlockGroup, whose Block is a keyframe unless a ReferenceBlock names an earlier one. */
static bool block_group(Reader *reader, int64_t offset, int64_t end, Scan *scan) {
   int64_t block_offset = -1, block_size = 0, duration = 0;
   bool referenced = false;
   while (offset < end) {
      int64_t id, size;
      if (!read_vint(reader, &offset, true, &id) || !read_vint(reader, &offset, false, &size) || size == UNKNOWN_SIZE) return false;
      if (id == ID_BLOCK) block_offset = offset, block_size = size;
      else if (id == ID_REFERENCE) referenced = true;
      else if (id == ID_BLOCK_DURATION && !read_uint(reader, offset, size, &duration)) return false;
      offset += size;
   }
   return block_offset < 0 || block(reader, block_offset, block_size, false, referenced, duration, scan);
}

/** The number of the `ordinal`th video track, in the order the demuxer creates streams. */
static bool video_track(Reader *reader, int64_t offset, int64_t end, int ordinal, int64_t *track) {
   while (offset < end) {
      int64_t id, size;
      if (!read_vint(reader, &offset, true, &id) || !read_vint(reader, &offset, false, &size) || size == UNKNOWN_SIZE) return false;
      if (id == ID_TRACK_ENTRY) {
         int64_t number = 0, type = 0;
         for (int64_t at = offset; at < offset + size;) {
            int64_t child_id, child_size;
            if (!read_vint(reader, &at, true, &child_id) || !read_vint(reader, &at, false, &child_size) || child_size == UNKNOWN_SIZE) return false;
            if (child_id == ID_TRACK_NUMBER && !read_uint(reader, at, child_size, &number)) return false;
            if (child_id == ID_TRACK_TYPE && !read_uint(reader, at, child_size, &type)) return false;
            at += child_size;
         }
         if (type == TRACK_VIDEO && ordinal-- == 0) {
            *track = number;
            return number > 0;
         }
      }
      offset += size;
   }
   return false;
}

bool mkv_frames(const char *path, int ordinal, int delay, int64_t frame_duration, PacketTable *out) {
   Reader *reader = calloc(1, sizeof *reader);
   if (!reader) return false;
   reader->file = open_file(path, "rb");
   bool ok = reader->file != NULL;
   if (ok) {
      setvbuf(reader->file, NULL, _IONBF, 0);
      fseeko(reader->file, 0, SEEK_END);
      reader->length = ftello(reader->file);
      reader->filled = 0;
      reader->start = 0;
   }
   Scan scan = {.track = -1, .out = out};
   int64_t offset = 0, segment_end = 0;
   /* EBML header, then the Segment whose children hold the clusters. */
   while (ok && offset < reader->length) {
      int64_t id, size;
      if (!read_vint(reader, &offset, true, &id) || !read_vint(reader, &offset, false, &size)) break;
      if (id == ID_SEGMENT) {
         segment_end = size == UNKNOWN_SIZE ? reader->length : offset + size;
         break;
      }
      if (size == UNKNOWN_SIZE) ok = false;
      offset += size;
   }
   ok = ok && segment_end > 0;
   while (ok && offset < segment_end && offset < reader->length) {
      int64_t id, size;
      if (!read_vint(reader, &offset, true, &id) || !read_vint(reader, &offset, false, &size)) break;
      if (id == ID_TRACKS && size != UNKNOWN_SIZE && !video_track(reader, offset, offset + size, ordinal, &scan.track)) ok = false;
      if (id != ID_CLUSTER) {
         if (size == UNKNOWN_SIZE) break;
         offset += size;
         continue;
      }
      if (scan.track < 0) {
         ok = false;
         break;
      }
      /* A cluster of unknown size, as an interrupted recording leaves, ends where the next top-level element starts. */
      int64_t end = size == UNKNOWN_SIZE ? segment_end : offset + size;
      while (offset < end && offset < reader->length) {
         int64_t child = offset, child_id, child_size;
         if (!read_vint(reader, &offset, true, &child_id) || !read_vint(reader, &offset, false, &child_size)) {
            offset = end;
            break;
         }
         if (size == UNKNOWN_SIZE && child_id == ID_CLUSTER) {
            offset = child;
            break;
         }
         if (child_size == UNKNOWN_SIZE) {
            ok = false;
            break;
         }
         if (child_id == ID_TIMESTAMP) ok = read_uint(reader, offset, child_size, &scan.cluster_time);
         else if (child_id == ID_SIMPLE_BLOCK) ok = block(reader, offset, child_size, true, false, 0, &scan);
         else if (child_id == ID_BLOCK_GROUP) ok = block_group(reader, offset, offset + child_size, &scan);
         offset += child_size;
         if (!ok || scan.laced) break;
      }
      if (scan.laced) ok = false;
   }
   if (reader->file) fclose(reader->file);
   free(reader);
   if (!ok || out->count < 1) return false;
   /*
    * Blocks are stored in decode order. Matroska keeps no decode times, so give each block the
    * presentation time `delay` places earlier in sorted order, which is the order it decodes in.
    */
   size_t count = out->count;
   int64_t *sorted = malloc(count * sizeof *sorted);
   if (!sorted) return false;
   memcpy(sorted, out->pts, count * sizeof *sorted);
   table_sort_values(sorted, count);
   for (size_t i = 0; i < count; i++) {
      out->dts[i] = i >= (size_t)delay ? sorted[i - delay] : sorted[0] - (int64_t)(delay - i) * (frame_duration > 0 ? frame_duration : 1);
      if (!out->duration[i]) out->duration[i] = frame_duration;
   }
   free(sorted);
   table_sort(out);
   return true;
}
