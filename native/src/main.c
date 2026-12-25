#include <errno.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <libavutil/error.h>
#include <libavutil/log.h>
#include <libavcodec/avcodec.h>
#include <libavformat/avformat.h>
#include <libavfilter/avfilter.h>
#include "core.h"
#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#include <windows.h>
#else
#include <sys/resource.h>
#include <unistd.h>
#ifdef __linux__
#include <sys/syscall.h>
#endif
#endif

static pthread_mutex_t output_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t registry_lock = PTHREAD_MUTEX_INITIALIZER;
static Request *requests = NULL;

static void put_u32(unsigned char *at, uint32_t value) {
   at[0] = (unsigned char)value;
   at[1] = (unsigned char)(value >> 8);
   at[2] = (unsigned char)(value >> 16);
   at[3] = (unsigned char)(value >> 24);
}

static uint32_t get_u32(const unsigned char *at) {
   return (uint32_t)at[0] | (uint32_t)at[1] << 8 | (uint32_t)at[2] << 16 | (uint32_t)at[3] << 24;
}

static void write_all(const void *data, size_t length) {
   const char *at = data;
   while (length) {
      size_t written = fwrite(at, 1, length, stdout);
      if (!written) {
         /* The client is gone; nothing useful remains to do. */
         _exit(0);
      }
      at += written;
      length -= written;
   }
}

static void write_frame(uint32_t id, unsigned char kind, const char *json, size_t json_length, const void *data, size_t length) {
   unsigned char header[13];
   put_u32(header, (uint32_t)(4 + 1 + 4 + json_length + length));
   put_u32(header + 4, id);
   header[8] = kind;
   put_u32(header + 9, (uint32_t)json_length);
   pthread_mutex_lock(&output_lock);
   write_all(header, sizeof header);
   if (json_length) write_all(json, json_length);
   if (length) write_all(data, length);
   fflush(stdout);
   pthread_mutex_unlock(&output_lock);
}

bool request_cancelled(Request *request) { return atomic_load(&request->cancelled); }

int request_interrupt(void *request) { return request && request_cancelled(request); }

void send_result(Request *request, const Str *json) {
   write_frame(request->id, OUT_RESULT, json && json->data ? json->data : "null", json && json->data ? json->length : 4, NULL, 0);
}

void send_error(Request *request, const char *format, ...) {
   char message[1024];
   va_list args;
   va_start(args, format);
   vsnprintf(message, sizeof message, format, args);
   va_end(args);
   Str json;
   str_init(&json);
   js_begin_object(&json);
   js_key(&json, "message");
   js_string(&json, message);
   js_key(&json, "cancelled");
   js_bool(&json, request_cancelled(request));
   js_end_object(&json);
   write_frame(request->id, OUT_ERROR, json.data, json.length, NULL, 0);
   str_free(&json);
}

void send_av_error(Request *request, int code, const char *what) {
   char reason[AV_ERROR_MAX_STRING_SIZE] = {0};
   av_strerror(code, reason, sizeof reason);
   send_error(request, "%s: %s", what, reason);
}

void send_progress(Request *request, double fraction, const char *stage) {
   Str json;
   str_init(&json);
   js_begin_object(&json);
   js_key(&json, "fraction");
   js_number(&json, fraction);
   if (stage) {
      js_key(&json, "stage");
      js_string(&json, stage);
   }
   js_end_object(&json);
   write_frame(request->id, OUT_PROGRESS, json.data, json.length, NULL, 0);
   str_free(&json);
}

bool send_chunk(Request *request, const Str *json, const void *data, size_t length) {
   if (request->flow) {
      pthread_mutex_lock(&request->lock);
      while (request->credit <= 0 && !request_cancelled(request)) pthread_cond_wait(&request->changed, &request->lock);
      request->credit -= (int64_t)length + 64;
      pthread_mutex_unlock(&request->lock);
   }
   if (request_cancelled(request)) return false;
   write_frame(request->id, OUT_CHUNK, json && json->data ? json->data : "{}", json && json->data ? json->length : 2, data, length);
   return true;
}

void lower_thread_priority(void) {
#ifdef _WIN32
   SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
#elif defined(__linux__)
   setpriority(PRIO_PROCESS, (id_t)syscall(SYS_gettid), 10);
#else
   pthread_set_qos_class_self_np(QOS_CLASS_UTILITY, 0);
#endif
}

int processors(void) {
#ifdef _WIN32
   const char *value = getenv("NUMBER_OF_PROCESSORS");
   return value ? atoi(value) : 2;
#else
   long count = sysconf(_SC_NPROCESSORS_ONLN);
   return count > 0 ? (int)count : 2;
#endif
}

/** Engine and library versions, for diagnostics. */
static void op_version(Request *request) {
   Str json;
   str_init(&json);
   js_begin_object(&json);
   js_key(&json, "engine");
   js_string(&json, ATTACUT_MEDIA_VERSION);
   js_key(&json, "libav");
   js_string(&json, av_version_info());
   js_key(&json, "libavformat");
   js_int(&json, avformat_version());
   js_key(&json, "libavcodec");
   js_int(&json, avcodec_version());
   js_end_object(&json);
   send_result(request, &json);
   str_free(&json);
}

static const struct {
   const char *name;
   Handler handler;
} operations[] = {
   {"version", op_version},
   {"probe", op_probe},       {"index", op_index},         {"window", op_window}, {"thumbnail", op_thumbnail},
   {"still", op_still},       {"waveform", op_waveform},   {"pcm", op_pcm},       {"play", op_play},
   {"skim", op_skim},         {"detect", op_detect},       {"export", op_export}, {"verify", op_verify},
   {"hash", op_hash},         {"hide", op_hide},
};

static void unregister(Request *request) {
   pthread_mutex_lock(&registry_lock);
   for (Request **at = &requests; *at; at = &(*at)->next)
      if (*at == request) {
         *at = request->next;
         break;
      }
   pthread_mutex_unlock(&registry_lock);
}

static Request *find(uint32_t id) {
   for (Request *request = requests; request; request = request->next)
      if (request->id == id) return request;
   return NULL;
}

static void *run(void *argument) {
   Request *request = argument;
   const char *op = json_string(request->args, "op");
   Handler handler = NULL;
   for (size_t i = 0; op && i < sizeof operations / sizeof *operations; i++)
      if (!strcmp(operations[i].name, op)) handler = operations[i].handler;
   if (handler) handler(request);
   else send_error(request, "Unknown operation %s", op ? op : "(none)");
   unregister(request);
   json_free(request->args);
   pthread_mutex_destroy(&request->lock);
   pthread_cond_destroy(&request->changed);
   free(request);
   return NULL;
}

static void signal_request(uint32_t id, bool cancel, int64_t credit) {
   pthread_mutex_lock(&registry_lock);
   Request *request = find(id);
   if (request) {
      pthread_mutex_lock(&request->lock);
      if (cancel) atomic_store(&request->cancelled, true);
      request->credit += credit;
      pthread_cond_broadcast(&request->changed);
      pthread_mutex_unlock(&request->lock);
   }
   pthread_mutex_unlock(&registry_lock);
}

static bool read_all(void *data, size_t length) {
   char *at = data;
   while (length) {
      size_t got = fread(at, 1, length, stdin);
      if (!got) return false;
      at += got;
      length -= got;
   }
   return true;
}

/** Release builds must carry every codec and filter that exports and previews ask for by name. */
static int check_components(void) {
   static const char *encoders[] = {"libx264", "libx264rgb", "libx265", "libvpx", "libvpx-vp9", "libaom-av1", "libopus", "libvorbis", "libmp3lame", "ffv1", "png", "mjpeg", "flac", "aac"};
   static const char *decoders[] = {"libdav1d", "h264", "hevc", "vp9", "prores", "flac", "aac", "opus"};
   static const char *filters[] = {"zscale", "tonemap", "bwdif", "scale", "atempo", "amix", "aresample", "scdet", "blackdetect", "silencedetect"};
   int missing = 0;
   for (size_t i = 0; i < sizeof encoders / sizeof *encoders; i++)
      if (!avcodec_find_encoder_by_name(encoders[i])) missing += fprintf(stderr, "Missing encoder %s\n", encoders[i]) > 0;
   for (size_t i = 0; i < sizeof decoders / sizeof *decoders; i++)
      if (!avcodec_find_decoder_by_name(decoders[i])) missing += fprintf(stderr, "Missing decoder %s\n", decoders[i]) > 0;
   for (size_t i = 0; i < sizeof filters / sizeof *filters; i++)
      if (!avfilter_get_by_name(filters[i])) missing += fprintf(stderr, "Missing filter %s\n", filters[i]) > 0;
   printf("attacut-media %s, libav %s: %s\n", ATTACUT_MEDIA_VERSION, av_version_info(), missing ? "incomplete" : "complete");
   return missing ? 1 : 0;
}

int main(int argc, char **argv) {
#ifdef _WIN32
   _setmode(_fileno(stdin), _O_BINARY);
   _setmode(_fileno(stdout), _O_BINARY);
#endif
   if (argc > 1 && !strcmp(argv[1], "--version")) {
      printf("attacut-media %s, libav %s\n", ATTACUT_MEDIA_VERSION, av_version_info());
      return 0;
   }
   if (argc > 1 && !strcmp(argv[1], "--check")) return check_components();
   av_log_set_level(getenv("ATTACUT_MEDIA_LOG") ? AV_LOG_INFO : AV_LOG_QUIET);
   setvbuf(stdout, NULL, _IOFBF, 1 << 16);
   for (;;) {
      unsigned char header[13];
      if (!read_all(header, sizeof header)) break;
      uint32_t total = get_u32(header);
      uint32_t id = get_u32(header + 4);
      unsigned char kind = header[8];
      uint32_t json_length = get_u32(header + 9);
      if (total < 9 || json_length > total - 9 || total > (64u << 20)) {
         fputs("attacut-media: malformed frame\n", stderr);
         return 2;
      }
      char *body = malloc((size_t)total - 9 + 1);
      if (!body || !read_all(body, total - 9)) break;
      body[total - 9] = 0;
      Json *args = json_parse(body, json_length);
      free(body);
      if (kind == IN_CANCEL) signal_request(id, true, 0);
      else if (kind == IN_CREDIT) signal_request(id, false, json_int(args, "bytes", 0));
      else if (kind == IN_REQUEST) {
         Request *request = calloc(1, sizeof *request);
         if (!request || !args) {
            json_free(args);
            free(request);
            continue;
         }
         request->id = id;
         request->args = args;
         request->flow = json_bool(args, "flow", false);
         request->credit = json_int(args, "credit", 0);
         atomic_init(&request->cancelled, false);
         pthread_mutex_init(&request->lock, NULL);
         pthread_cond_init(&request->changed, NULL);
         pthread_mutex_lock(&registry_lock);
         request->next = requests;
         requests = request;
         pthread_mutex_unlock(&registry_lock);
         pthread_attr_t attributes;
         pthread_attr_init(&attributes);
         pthread_attr_setdetachstate(&attributes, PTHREAD_CREATE_DETACHED);
         pthread_attr_setstacksize(&attributes, 4 << 20);
         pthread_t thread;
         if (pthread_create(&thread, &attributes, run, request)) {
            unregister(request);
            send_error(request, "Could not start work: %s", strerror(errno));
            json_free(args);
            free(request);
         }
         pthread_attr_destroy(&attributes);
         continue;
      }
      json_free(args);
   }
   /* The client closed its end: cancel everything still running and leave. */
   pthread_mutex_lock(&registry_lock);
   for (Request *request = requests; request; request = request->next) atomic_store(&request->cancelled, true);
   pthread_mutex_unlock(&registry_lock);
   _exit(0);
}
