#pragma once
#include <pthread.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include "json.h"

/* Frame kinds sent by the client. */
enum { IN_REQUEST = 1, IN_CANCEL = 2, IN_CREDIT = 3 };
/* Frame kinds sent to the client. */
enum { OUT_RESULT = 1, OUT_ERROR = 2, OUT_CHUNK = 3, OUT_PROGRESS = 4 };

typedef struct Request {
   uint32_t id;
   Json *args;
   atomic_bool cancelled;
   /** Bytes of chunk payload the client is ready to receive; streaming ops wait on it. */
   int64_t credit;
   bool flow;
   pthread_mutex_t lock;
   pthread_cond_t changed;
   struct Request *next;
} Request;

typedef void (*Handler)(Request *request);

bool request_cancelled(Request *request);
/** Interrupt callback for libav I/O, so cancelling stops blocking reads. */
int request_interrupt(void *request);

void send_result(Request *request, const Str *json);
void send_error(Request *request, const char *format, ...);
void send_progress(Request *request, double fraction, const char *stage);
/**
 * Sends a chunk. Streaming requests (args.flow = true) block here until the client has granted
 * enough credit, so decoding never runs further ahead than the consumer allows.
 * Returns false once the request is cancelled.
 */
bool send_chunk(Request *request, const Str *json, const void *data, size_t length);

/** Writes an error built from a libav error code. */
void send_av_error(Request *request, int code, const char *what);
/** Sets the calling thread to background priority for long scans. */
void lower_thread_priority(void);
/** Logical processors, for splitting long scans. */
int processors(void);

/* Operations. */
void op_probe(Request *request);
void op_index(Request *request);
void op_window(Request *request);
void op_thumbnail(Request *request);
void op_still(Request *request);
void op_waveform(Request *request);
void op_pcm(Request *request);
void op_play(Request *request);
void op_skim(Request *request);
void op_detect(Request *request);
void op_export(Request *request);
void op_verify(Request *request);
void op_hash(Request *request);
void op_hide(Request *request);
