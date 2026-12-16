#pragma once
#include <stddef.h>
#include <stdint.h>
#include <stdbool.h>

typedef enum { JSON_NULL, JSON_BOOL, JSON_NUMBER, JSON_STRING, JSON_ARRAY, JSON_OBJECT } JsonType;

typedef struct Json {
   JsonType type;
   char *key;
   char *string;
   double number;
   bool boolean;
   struct Json *child;
   struct Json *next;
} Json;

Json *json_parse(const char *text, size_t length);
void json_free(Json *value);
Json *json_get(const Json *object, const char *key);
double json_number(const Json *object, const char *key, double fallback);
int64_t json_int(const Json *object, const char *key, int64_t fallback);
bool json_bool(const Json *object, const char *key, bool fallback);
const char *json_string(const Json *object, const char *key);
size_t json_length(const Json *array);

/** A growable byte buffer that also writes JSON. Allocation failure aborts the process. */
typedef struct {
   char *data;
   size_t length;
   size_t capacity;
   bool comma;
} Str;

void str_init(Str *s);
void str_free(Str *s);
void str_append(Str *s, const char *data, size_t length);
void str_printf(Str *s, const char *format, ...);
void str_char(Str *s, char c);

void js_begin_object(Str *s);
void js_end_object(Str *s);
void js_begin_array(Str *s);
void js_end_array(Str *s);
void js_key(Str *s, const char *key);
void js_string(Str *s, const char *value);
void js_number(Str *s, double value);
void js_int(Str *s, int64_t value);
void js_bool(Str *s, bool value);
void js_null(Str *s);
void js_raw(Str *s, const char *raw);
