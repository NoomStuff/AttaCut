#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "media.h"

static pthread_mutex_t cache_lock = PTHREAD_MUTEX_INITIALIZER;
static SourceIndex *cache = NULL;
/** Builders wait on this instead of scanning the same file twice. */
static pthread_cond_t cache_changed = PTHREAD_COND_INITIALIZER;

typedef struct {
   const char *path;
   int64_t size;
   int64_t modified;
   bool building;
} Building;

static Building building[16];

/* ---- MP4 sample tables, read without touching sample data. ---- */

typedef struct {
   const uint8_t *data;
   size_t start;
   size_t end;
} Box;

static uint32_t be32(const uint8_t *p) { return (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3]; }
static uint64_t be64(const uint8_t *p) { return (uint64_t)be32(p) << 32 | be32(p + 4); }

/** The next child box at or after *cursor inside parent; false when none remain or the layout is invalid. */
static bool next_box(const Box *parent, size_t *cursor, char type[5], Box *child) {
   if (*cursor + 8 > parent->end) return false;
   const uint8_t *at = parent->data + *cursor;
   uint64_t size = be32(at);
   size_t header = 8;
   if (size == 1) {
      if (*cursor + 16 > parent->end) return false;
      size = be64(at + 8);
      header = 16;
   } else if (size == 0) size = parent->end - *cursor;
   if (size < header || *cursor + size > parent->end) return false;
   memcpy(type, at + 4, 4);
   type[4] = 0;
   *child = (Box){parent->data, *cursor + header, *cursor + (size_t)size};
   *cursor += (size_t)size;
   return true;
}

static bool find_child(const Box *parent, const char *wanted, Box *out) {
   size_t cursor = parent->start;
   char type[5];
   Box child;
   while (next_box(parent, &cursor, type, &child))
      if (!memcmp(type, wanted, 4)) {
         *out = child;
         return true;
      }
   return false;
}

static bool entry_count(const Box *box, size_t stride, uint32_t *count) {
   if (box->start + 8 > box->end) return false;
   *count = be32(box->data + box->start + 4);
   return box->start + 8 + (uint64_t)*count * stride <= box->end;
}

/**
 * Presentation time of every video sample from stts, ctts, stss and a simple edit list, using the same
 * arithmetic as libav's MOV demuxer, so the values equal the PTS of demuxed packets. Returns false for
 * layouts this reader does not model (fragments, several video tracks, complex edits).
 */
static bool mov_table(const uint8_t *moov, size_t length, PacketTable *out, PacketTable *lead) {
   Box root = {moov, 0, length};
   Box probe;
   if (find_child(&root, "mvex", &probe)) return false;
   Box mvhd;
   if (!find_child(&root, "mvhd", &mvhd) || mvhd.start + 24 > mvhd.end) return false;
   uint32_t movie_scale = be32(moov + mvhd.start + (moov[mvhd.start] == 1 ? 20 : 12));
   Box track = {0}, media = {0};
   int videos = 0;
   size_t cursor = 0;
   char type[5];
   Box child;
   while (next_box(&root, &cursor, type, &child)) {
      if (memcmp(type, "trak", 4)) continue;
      Box mdia, hdlr;
      if (!find_child(&child, "mdia", &mdia) || !find_child(&mdia, "hdlr", &hdlr) || hdlr.start + 12 > hdlr.end) continue;
      if (memcmp(moov + hdlr.start + 8, "vide", 4)) continue;
      videos++;
      track = child;
      media = mdia;
   }
   if (videos != 1) return false;
   Box mdhd, minf, stbl, stts, stss = {0}, ctts = {0};
   if (!find_child(&media, "mdhd", &mdhd) || !find_child(&media, "minf", &minf) || !find_child(&minf, "stbl", &stbl)) return false;
   if (!find_child(&stbl, "stts", &stts)) return false;
   bool has_stss = find_child(&stbl, "stss", &stss);
   bool has_ctts = find_child(&stbl, "ctts", &ctts);
   uint32_t timing_count, key_count = 0, composition_count = 0;
   if (!entry_count(&stts, 8, &timing_count)) return false;
   if (has_stss && !entry_count(&stss, 4, &key_count)) return false;
   if (has_ctts && !entry_count(&ctts, 8, &composition_count)) return false;
   (void)mdhd;
   uint64_t total = 0;
   for (uint32_t i = 0; i < timing_count; i++) total += be32(moov + stts.start + 8 + i * 8);
   if (!total || total > 50000000) return false;
   /* A single edit with a media start shifts every timestamp; a leading empty edit delays them. */
   int64_t media_offset = 0, empty = 0;
   bool edited = false;
   Box edts, elst;
   if (find_child(&track, "edts", &edts) && find_child(&edts, "elst", &elst)) {
      edited = true;
      bool wide = moov[elst.start] == 1;
      size_t stride = wide ? 20 : 12;
      uint32_t edits;
      if (!entry_count(&elst, stride, &edits)) return false;
      int media_edits = 0;
      for (uint32_t i = 0; i < edits; i++) {
         const uint8_t *p = moov + elst.start + 8 + i * stride;
         int64_t duration = wide ? (int64_t)be64(p) : be32(p);
         int64_t media_time = wide ? (int64_t)be64(p + 8) : (int32_t)be32(p + 4);
         const uint8_t *rate = p + (wide ? 16 : 8);
         if (rate[0] != 0 || rate[1] != 1 || rate[2] != 0 || rate[3] != 0) return false;
         if (media_time == -1 && media_edits == 0) empty += duration;
         else if (media_time >= 0 && media_edits++ == 0) media_offset = media_time;
         else return false;
      }
   }
   uint32_t media_scale = be32(moov + mdhd.start + (moov[mdhd.start] == 1 ? 20 : 12));
   if (!media_scale || !movie_scale) return false;
   int64_t delay = av_rescale(empty, media_scale, movie_scale);
   uint32_t ti = 0, ci = 0, key_cursor = 0;
   uint64_t ts = 0, cs = 0;
   int64_t time = 0;
   uint32_t next_key = has_stss && key_count ? be32(moov + stss.start + 8) - 1 : UINT32_MAX;
   for (uint64_t sample = 0; sample < total; sample++) {
      bool key = !has_stss || sample == next_key;
      if (has_stss && key) {
         key_cursor++;
         next_key = key_cursor < key_count ? be32(moov + stss.start + 8 + key_cursor * 4) - 1 : UINT32_MAX;
      }
      while (ti < timing_count && sample >= ts + be32(moov + stts.start + 8 + ti * 8)) {
         time += (int64_t)be32(moov + stts.start + 8 + ti * 8) * be32(moov + stts.start + 12 + ti * 8);
         ts += be32(moov + stts.start + 8 + ti * 8);
         ti++;
      }
      if (ti >= timing_count) return false;
      while (ci < composition_count && sample >= cs + be32(moov + ctts.start + 8 + ci * 8)) cs += be32(moov + ctts.start + 8 + ci++ * 8);
      int64_t delta = be32(moov + stts.start + 12 + ti * 8);
      int64_t dts = time + (int64_t)(sample - ts) * delta;
      int32_t offset = ci < composition_count ? (int32_t)be32(moov + ctts.start + 12 + ci * 8) : 0;
      int64_t pts = dts + offset - media_offset + delay;
      /* Samples the edit list hides before the presentation start are not frames anyone sees, but the first
         visible frames may decode from them, so they are kept aside. */
      table_push(pts >= delay ? out : lead, pts, dts - media_offset + delay, delta, key);
   }
   if (has_stss && key_cursor != key_count) return false;
   /* When an edit starts between two frames, libav rebases the track so its first visible frame lands on
      the edit start (min_corrected_pts in mov_fix_index); without this every time here would be late. */
   if (edited && out->count) {
      int64_t first = INT64_MAX;
      for (size_t i = 0; i < out->count; i++) first = FFMIN(first, out->pts[i]);
      int64_t shift = first - delay;
      if (shift > 0) {
         for (size_t i = 0; i < out->count; i++) out->pts[i] -= shift, out->dts[i] -= shift;
         for (size_t i = 0; i < lead->count; i++) lead->pts[i] -= shift, lead->dts[i] -= shift;
      }
   }
   /* Only the hidden frames from the last hidden keyframe on are needed to decode the first visible ones. */
   int64_t lead_key = INT64_MIN;
   for (size_t i = 0; i < lead->count; i++)
      if (lead->key[i]) lead_key = FFMAX(lead_key, lead->dts[i]);
   PacketTable hidden = *lead;
   table_init(lead);
   if (lead_key != INT64_MIN)
      for (size_t i = 0; i < hidden.count; i++)
         if (hidden.dts[i] >= lead_key) table_push(lead, hidden.pts[i], hidden.dts[i], hidden.duration[i], hidden.key[i]);
   table_free(&hidden);
   table_sort(lead);
   table_sort(out);
   return out->count > 0;
}

static bool read_moov(const char *path, int64_t size, PacketTable *out, PacketTable *lead) {
   FILE *file = open_file(path, "rb");
   if (!file) return false;
   bool ok = false;
   int64_t offset = 0;
   uint8_t header[16];
   while (offset + 8 <= size) {
      if (fseeko(file, offset, SEEK_SET) || fread(header, 1, 16, file) < 8) break;
      uint64_t box = be32(header);
      int64_t header_size = 8;
      if (box == 1) {
         box = be64(header + 8);
         header_size = 16;
      } else if (box == 0) box = (uint64_t)(size - offset);
      if ((int64_t)box < header_size || offset + (int64_t)box > size) break;
      if (memcmp(header + 4, "moov", 4)) {
         offset += (int64_t)box;
         continue;
      }
      size_t length = (size_t)box - (size_t)header_size;
      if (length > (256u << 20)) break;
      uint8_t *moov = malloc(length);
      if (moov && !fseeko(file, offset + header_size, SEEK_SET) && fread(moov, 1, length, file) == length) ok = mov_table(moov, length, out, lead);
      free(moov);
      break;
   }
   fclose(file);
   return ok;
}

/** Keyframes listed by the container's own index (Matroska cues, AVI idx1), without reading packets. */
static bool container_keyframes(const AVStream *stream, PacketTable *out) {
   int count = avformat_index_get_entries_count(stream);
   if (count < 2) return false;
   for (int i = 0; i < count; i++) {
      const AVIndexEntry *entry = avformat_index_get_entry((AVStream *)stream, i);
      if (entry && (entry->flags & AVINDEX_KEYFRAME)) table_push(out, entry->timestamp, entry->timestamp, 0, true);
   }
   table_sort(out);
   return out->count > 1;
}

/** Every packet of one stream, demuxed from the start. Other streams are discarded by the demuxer. */
static bool scan_packets(Request *request, AVFormatContext *format, int index, PacketTable *out) {
   for (unsigned i = 0; i < format->nb_streams; i++) format->streams[i]->discard = (int)i == index ? AVDISCARD_DEFAULT : AVDISCARD_ALL;
   AVPacket *packet = av_packet_alloc();
   while (!request_cancelled(request) && av_read_frame(format, packet) >= 0) {
      if (packet->stream_index == index && packet->pts != AV_NOPTS_VALUE && !(packet->flags & AV_PKT_FLAG_DISCARD))
         table_push(out, packet->pts, packet->dts == AV_NOPTS_VALUE ? packet->pts : packet->dts, packet->duration, packet->flags & AV_PKT_FLAG_KEY);
      av_packet_unref(packet);
   }
   av_packet_free(&packet);
   table_sort(out);
   return !request_cancelled(request);
}

static SourceIndex *cached(const char *path, int64_t size, int64_t modified, bool complete) {
   for (SourceIndex *index = cache; index; index = index->next)
      if (!strcmp(index->path, path) && index->size == size && index->modified == modified && (index->complete || !complete)) return index;
   return NULL;
}

static void store(SourceIndex *index) {
   /* Keep a handful of indexes; unused old ones go first. */
   int count = 0;
   for (SourceIndex *item = cache; item; item = item->next) count++;
   while (count >= 8) {
      SourceIndex **victim = NULL;
      for (SourceIndex **at = &cache; *at; at = &(*at)->next)
         if (!(*at)->users) victim = at;
      if (!victim) break;
      SourceIndex *gone = *victim;
      *victim = gone->next;
      table_free(&gone->frames);
      table_free(&gone->lead);
      free(gone->path);
      free(gone);
      count--;
   }
   index->next = cache;
   cache = index;
}

static Building *claim(const char *path, int64_t size, int64_t modified) {
   for (;;) {
      bool busy = false;
      for (int i = 0; i < 16; i++)
         if (building[i].building && !strcmp(building[i].path, path) && building[i].size == size && building[i].modified == modified) busy = true;
      if (!busy) break;
      pthread_cond_wait(&cache_changed, &cache_lock);
   }
   for (int i = 0; i < 16; i++)
      if (!building[i].building) {
         building[i] = (Building){path, size, modified, true};
         return &building[i];
      }
   return NULL;
}

/** How many real video tracks precede `stream`. Cover art is a video stream but not a track. */
static int video_ordinal(const AVFormatContext *format, int stream) {
   int ordinal = 0;
   for (int i = 0; i < stream; i++) {
      const AVStream *other = format->streams[i];
      if (other->codecpar->codec_type == AVMEDIA_TYPE_VIDEO && !(other->disposition & AV_DISPOSITION_ATTACHED_PIC)) ordinal++;
   }
   return ordinal;
}

SourceIndex *index_acquire(Request *request, const char *path, bool scan) {
   int64_t size, modified;
   if (!file_identity(path, &size, &modified)) {
      send_error(request, "The video file is missing.");
      return NULL;
   }
   pthread_mutex_lock(&cache_lock);
   Building *slot = claim(path, size, modified);
   SourceIndex *found = cached(path, size, modified, scan);
   if (found) {
      found->users++;
      if (slot) slot->building = false;
      pthread_cond_broadcast(&cache_changed);
      pthread_mutex_unlock(&cache_lock);
      return found;
   }
   pthread_mutex_unlock(&cache_lock);

   AVFormatContext *format = open_source(request, path);
   SourceIndex *index = NULL;
   if (format) {
      int stream = primary_video_index(format);
      index = calloc(1, sizeof *index);
      index->path = strdup(path);
      index->size = size;
      index->modified = modified;
      index->stream = stream;
      index->users = 1;
      table_init(&index->frames);
      table_init(&index->lead);
      if (stream < 0) {
         send_error(request, "This file does not contain a video track.");
         free(index->path);
         free(index);
         index = NULL;
      } else {
         index->time_base = format->streams[stream]->time_base;
         const char *name = format->iformat->name;
         bool mov = strstr(name, "mov") || strstr(name, "mp4");
         bool matroska = strstr(name, "matroska") != NULL;
         const AVStream *video = format->streams[stream];
         AVRational rate = video->avg_frame_rate.num ? video->avg_frame_rate : video->r_frame_rate;
         int64_t frame_duration = rate.num ? av_rescale_q(1, av_inv_q(rate), video->time_base) : 0;
         if (mov && read_moov(path, size, &index->frames, &index->lead)) index->complete = true;
         else if (matroska && scan && mkv_frames(path, video_ordinal(format, stream), video->codecpar->video_delay, frame_duration, &index->frames)) index->complete = true;
         else {
            table_free(&index->frames);
            table_free(&index->lead);
            if (scan) {
               lower_thread_priority();
               index->complete = scan_packets(request, format, stream, &index->frames);
            } else container_keyframes(format->streams[stream], &index->frames);
         }
         if (request_cancelled(request)) {
            send_error(request, "Cancelled");
            table_free(&index->frames);
            table_free(&index->lead);
            free(index->path);
            free(index);
            index = NULL;
         }
      }
      avformat_close_input(&format);
   }
   pthread_mutex_lock(&cache_lock);
   if (index && (index->complete || index->frames.count)) store(index);
   else if (index) index->users = -1;
   if (slot) slot->building = false;
   pthread_cond_broadcast(&cache_changed);
   pthread_mutex_unlock(&cache_lock);
   return index;
}

void index_release(SourceIndex *index) {
   if (!index) return;
   pthread_mutex_lock(&cache_lock);
   if (index->users < 0) {
      table_free(&index->frames);
      table_free(&index->lead);
      free(index->path);
      free(index);
   } else index->users--;
   pthread_mutex_unlock(&cache_lock);
}

static size_t lower_bound(const int64_t *values, size_t count, int64_t target) {
   size_t low = 0, high = count;
   while (low < high) {
      size_t middle = (low + high) / 2;
      if (values[middle] < target) low = middle + 1;
      else high = middle;
   }
   return low;
}

static SourceIndex *complete_index(const char *path) {
   int64_t size, modified;
   if (!file_identity(path, &size, &modified)) return NULL;
   pthread_mutex_lock(&cache_lock);
   SourceIndex *found = cached(path, size, modified, true);
   if (found) found->users++;
   pthread_mutex_unlock(&cache_lock);
   return found;
}

/**
 * The rows a cut near [from, to] needs: from the keyframe that starts the frame showing at `from`, through the
 * keyframe after `to`. Leading pictures of that keyframe show before it but decode after it, so they are kept too.
 */
static void select_window(const PacketTable *rows, const PacketTable *lead, int64_t from, int64_t to, PacketTable *out) {
   if (!rows->count) return;
   size_t first = lower_bound(rows->pts, rows->count, from);
   if (first == rows->count || rows->pts[first] > from) first = first ? first - 1 : 0;
   while (first > 0 && !rows->key[first]) first--;
   const int64_t key_dts = rows->dts[first];
   size_t begin = first > 256 ? first - 256 : 0;
   size_t last = lower_bound(rows->pts, rows->count, to);
   while (last < rows->count && !rows->key[last]) last++;
   if (last < rows->count) last++;
   /* The first visible frames decode from a keyframe the edit list hides; the cut needs it to start there. */
   if (first == 0 && !rows->key[0] && lead)
      for (size_t i = 0; i < lead->count; i++) table_push(out, lead->pts[i], lead->dts[i], lead->duration[i], lead->key[i]);
   for (size_t i = begin; i < last; i++)
      if (i >= first || rows->dts[i] >= key_dts) table_push(out, rows->pts[i], rows->dts[i], rows->duration[i], rows->key[i]);
}

bool read_window(Request *request, const char *path, int stream, int64_t from, int64_t to, PacketTable *out) {
   SourceIndex *index = complete_index(path);
   if (index && index->stream == stream) {
      select_window(&index->frames, &index->lead, from, to, out);
      index_release(index);
      return true;
   }
   index_release(index);
   AVFormatContext *format = open_source(request, path);
   if (!format) return false;
   if (stream < 0 || stream >= (int)format->nb_streams) {
      avformat_close_input(&format);
      send_error(request, "Unknown stream");
      return false;
   }
   for (unsigned i = 0; i < format->nb_streams; i++) format->streams[i]->discard = (int)i == stream ? AVDISCARD_DEFAULT : AVDISCARD_ALL;
   AVRational base = format->streams[stream]->time_base;
   int64_t second = av_rescale_q(1, (AVRational){1, 1}, base);
   int64_t start_time = format->streams[stream]->start_time == AV_NOPTS_VALUE ? 0 : format->streams[stream]->start_time;
   AVPacket *packet = av_packet_alloc();
   /* Demuxers land near a seek target, not on it: back off until a keyframe at or before `from` is read. */
   for (int64_t back = 2 * second;; back *= 4) {
      table_free(out);
      int64_t target = from - back;
      bool from_start = target <= start_time;
      if (from_start) seek_start(format, stream);
      else av_seek_frame(format, stream, target, AVSEEK_FLAG_BACKWARD);
      bool seen_start_key = false, past_end = false;
      while (!request_cancelled(request) && av_read_frame(format, packet) >= 0) {
         if (packet->stream_index == stream && packet->pts != AV_NOPTS_VALUE && !(packet->flags & AV_PKT_FLAG_DISCARD)) {
            bool key = packet->flags & AV_PKT_FLAG_KEY;
            if (key && packet->pts <= from) seen_start_key = true;
            if (seen_start_key || from_start) table_push(out, packet->pts, packet->dts == AV_NOPTS_VALUE ? packet->pts : packet->dts, packet->duration, key);
            if (packet->pts > to && key) past_end = true;
            /* Read a little past the next keyframe so reordered frames before it are complete. */
            if (past_end && packet->dts != AV_NOPTS_VALUE && packet->dts > to + second) {
               av_packet_unref(packet);
               break;
            }
         }
         av_packet_unref(packet);
      }
      if (request_cancelled(request)) break;
      if (seen_start_key || from_start) break;
   }
   av_packet_free(&packet);
   avformat_close_input(&format);
   if (request_cancelled(request)) {
      send_error(request, "Cancelled");
      return false;
   }
   table_sort(out);
   PacketTable rows = *out;
   table_init(out);
   select_window(&rows, NULL, from, to, out);
   table_free(&rows);
   return true;
}

int64_t keyframe_before(Request *request, const char *path, int stream, int64_t time) {
   SourceIndex *index = complete_index(path);
   if (!index) {
      int64_t size, modified;
      if (file_identity(path, &size, &modified)) {
         pthread_mutex_lock(&cache_lock);
         index = cached(path, size, modified, false);
         if (index) index->users++;
         pthread_mutex_unlock(&cache_lock);
      }
   }
   if (index && index->stream == stream && index->frames.count) {
      const PacketTable *frames = &index->frames;
      size_t at = lower_bound(frames->pts, frames->count, time + 1);
      int64_t found = AV_NOPTS_VALUE;
      while (at > 0) {
         at--;
         if (frames->key[at]) {
            found = frames->pts[at];
            break;
         }
      }
      index_release(index);
      if (found != AV_NOPTS_VALUE) return found;
   } else index_release(index);
   PacketTable window;
   table_init(&window);
   int64_t found = AV_NOPTS_VALUE;
   if (read_window(request, path, stream, time, time, &window))
      for (size_t i = 0; i < window.count; i++)
         if (window.key[i] && window.pts[i] <= time) found = window.pts[i];
   table_free(&window);
   return found;
}

static void write_table(Request *request, const PacketTable *table, AVRational base, bool complete, bool frames_only) {
   Str json;
   str_init(&json);
   js_begin_object(&json);
   js_key(&json, "count");
   js_int(&json, (int64_t)table->count);
   js_key(&json, "timeBase");
   js_begin_array(&json);
   js_int(&json, base.num);
   js_int(&json, base.den);
   js_end_array(&json);
   js_key(&json, "complete");
   js_bool(&json, complete);
   js_key(&json, "columns");
   js_raw(&json, frames_only ? "[\"pts\",\"key\"]" : "[\"pts\",\"dts\",\"duration\",\"key\"]");
   js_end_object(&json);
   Str data;
   str_init(&data);
   write_doubles(&data, table->pts, table->count);
   if (!frames_only) {
      write_doubles(&data, table->dts, table->count);
      int64_t *durations = malloc(table->count * sizeof *durations + 1);
      for (size_t i = 0; i < table->count; i++) durations[i] = table->duration[i];
      write_doubles(&data, durations, table->count);
      free(durations);
   }
   str_append(&data, (const char *)table->key, table->count);
   send_chunk(request, &json, data.data, data.length);
   str_free(&data);
   send_result(request, &json);
   str_free(&json);
}

void op_index(Request *request) {
   const char *path = json_string(request->args, "path");
   if (!path) return send_error(request, "Missing path");
   bool scan = json_bool(request->args, "scan", true);
   SourceIndex *index = index_acquire(request, path, scan);
   if (!index) return;
   write_table(request, &index->frames, index->time_base, index->complete, true);
   index_release(index);
}

void op_window(Request *request) {
   const char *path = json_string(request->args, "path");
   if (!path) return send_error(request, "Missing path");
   int stream = (int)json_int(request->args, "stream", -1);
   int64_t from = json_int(request->args, "from", 0), to = json_int(request->args, "to", 0);
   PacketTable table;
   table_init(&table);
   if (read_window(request, path, stream, from, to, &table)) {
      AVRational base = {(int)json_int(request->args, "baseNum", 1), (int)json_int(request->args, "baseDen", 1)};
      write_table(request, &table, base, false, false);
   }
   table_free(&table);
}
