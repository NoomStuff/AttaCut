#include "json.h"
#include <math.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static void *checked(void *pointer) {
   if (!pointer) {
      fputs("attacut-media: out of memory\n", stderr);
      abort();
   }
   return pointer;
}

typedef struct {
   const char *at;
   const char *end;
   int depth;
} Parser;

static void skip_space(Parser *p) {
   while (p->at < p->end && (*p->at == ' ' || *p->at == '\t' || *p->at == '\n' || *p->at == '\r')) p->at++;
}

static int hex_value(char c) {
   if (c >= '0' && c <= '9') return c - '0';
   if (c >= 'a' && c <= 'f') return c - 'a' + 10;
   if (c >= 'A' && c <= 'F') return c - 'A' + 10;
   return -1;
}

static bool read_hex4(Parser *p, unsigned *out) {
   if (p->end - p->at < 4) return false;
   unsigned value = 0;
   for (int i = 0; i < 4; i++) {
      int digit = hex_value(p->at[i]);
      if (digit < 0) return false;
      value = value * 16 + (unsigned)digit;
   }
   p->at += 4;
   *out = value;
   return true;
}

static void put_utf8(Str *s, unsigned code) {
   if (code < 0x80) str_char(s, (char)code);
   else if (code < 0x800) {
      str_char(s, (char)(0xC0 | (code >> 6)));
      str_char(s, (char)(0x80 | (code & 0x3F)));
   } else if (code < 0x10000) {
      str_char(s, (char)(0xE0 | (code >> 12)));
      str_char(s, (char)(0x80 | ((code >> 6) & 0x3F)));
      str_char(s, (char)(0x80 | (code & 0x3F)));
   } else {
      str_char(s, (char)(0xF0 | (code >> 18)));
      str_char(s, (char)(0x80 | ((code >> 12) & 0x3F)));
      str_char(s, (char)(0x80 | ((code >> 6) & 0x3F)));
      str_char(s, (char)(0x80 | (code & 0x3F)));
   }
}

static char *parse_string(Parser *p) {
   if (p->at >= p->end || *p->at != '"') return NULL;
   p->at++;
   Str s;
   str_init(&s);
   while (p->at < p->end && *p->at != '"') {
      char c = *p->at++;
      if (c != '\\') {
         str_char(&s, c);
         continue;
      }
      if (p->at >= p->end) break;
      c = *p->at++;
      switch (c) {
      case 'n': str_char(&s, '\n'); break;
      case 't': str_char(&s, '\t'); break;
      case 'r': str_char(&s, '\r'); break;
      case 'b': str_char(&s, '\b'); break;
      case 'f': str_char(&s, '\f'); break;
      case 'u': {
         unsigned code;
         if (!read_hex4(p, &code)) goto fail;
         if (code >= 0xD800 && code < 0xDC00 && p->end - p->at >= 6 && p->at[0] == '\\' && p->at[1] == 'u') {
            p->at += 2;
            unsigned low;
            if (!read_hex4(p, &low)) goto fail;
            code = 0x10000 + ((code - 0xD800) << 10) + (low - 0xDC00);
         }
         put_utf8(&s, code);
         break;
      }
      default: str_char(&s, c);
      }
   }
   if (p->at >= p->end) goto fail;
   p->at++;
   str_char(&s, 0);
   return s.data;
fail:
   str_free(&s);
   return NULL;
}

static Json *parse_value(Parser *p);

static Json *new_value(JsonType type) {
   Json *value = checked(calloc(1, sizeof(Json)));
   value->type = type;
   return value;
}

static Json *parse_container(Parser *p, bool object) {
   if (++p->depth > 64) return NULL;
   Json *container = new_value(object ? JSON_OBJECT : JSON_ARRAY);
   Json **tail = &container->child;
   p->at++;
   skip_space(p);
   if (p->at < p->end && *p->at == (object ? '}' : ']')) {
      p->at++;
      p->depth--;
      return container;
   }
   for (;;) {
      skip_space(p);
      char *key = NULL;
      if (object) {
         key = parse_string(p);
         if (!key) goto fail;
         skip_space(p);
         if (p->at >= p->end || *p->at != ':') {
            free(key);
            goto fail;
         }
         p->at++;
      }
      Json *item = parse_value(p);
      if (!item) {
         free(key);
         goto fail;
      }
      item->key = key;
      *tail = item;
      tail = &item->next;
      skip_space(p);
      if (p->at < p->end && *p->at == ',') {
         p->at++;
         continue;
      }
      if (p->at < p->end && *p->at == (object ? '}' : ']')) {
         p->at++;
         p->depth--;
         return container;
      }
      goto fail;
   }
fail:
   json_free(container);
   return NULL;
}

static Json *parse_value(Parser *p) {
   skip_space(p);
   if (p->at >= p->end) return NULL;
   char c = *p->at;
   if (c == '{' || c == '[') return parse_container(p, c == '{');
   if (c == '"') {
      char *text = parse_string(p);
      if (!text) return NULL;
      Json *value = new_value(JSON_STRING);
      value->string = text;
      return value;
   }
   if (p->end - p->at >= 4 && !memcmp(p->at, "true", 4)) {
      p->at += 4;
      Json *value = new_value(JSON_BOOL);
      value->boolean = true;
      return value;
   }
   if (p->end - p->at >= 5 && !memcmp(p->at, "false", 5)) {
      p->at += 5;
      return new_value(JSON_BOOL);
   }
   if (p->end - p->at >= 4 && !memcmp(p->at, "null", 4)) {
      p->at += 4;
      return new_value(JSON_NULL);
   }
   char buffer[64];
   size_t length = 0;
   while (p->at < p->end && length < sizeof buffer - 1 && strchr("+-0123456789.eE", *p->at)) buffer[length++] = *p->at++;
   if (!length) return NULL;
   buffer[length] = 0;
   char *end;
   double number = strtod(buffer, &end);
   if (*end) return NULL;
   Json *value = new_value(JSON_NUMBER);
   value->number = number;
   return value;
}

Json *json_parse(const char *text, size_t length) {
   Parser p = {text, text + length, 0};
   Json *value = parse_value(&p);
   skip_space(&p);
   if (value && p.at != p.end) {
      json_free(value);
      return NULL;
   }
   return value;
}

void json_free(Json *value) {
   while (value) {
      Json *next = value->next;
      json_free(value->child);
      free(value->key);
      free(value->string);
      free(value);
      value = next;
   }
}

Json *json_get(const Json *object, const char *key) {
   if (!object || object->type != JSON_OBJECT) return NULL;
   for (Json *item = object->child; item; item = item->next)
      if (!strcmp(item->key, key)) return item;
   return NULL;
}

double json_number(const Json *object, const char *key, double fallback) {
   const Json *value = json_get(object, key);
   return value && value->type == JSON_NUMBER ? value->number : fallback;
}

int64_t json_int(const Json *object, const char *key, int64_t fallback) {
   const Json *value = json_get(object, key);
   return value && value->type == JSON_NUMBER && isfinite(value->number) ? (int64_t)llround(value->number) : fallback;
}

bool json_bool(const Json *object, const char *key, bool fallback) {
   const Json *value = json_get(object, key);
   return value && value->type == JSON_BOOL ? value->boolean : fallback;
}

const char *json_string(const Json *object, const char *key) {
   const Json *value = json_get(object, key);
   return value && value->type == JSON_STRING ? value->string : NULL;
}

size_t json_length(const Json *array) {
   size_t count = 0;
   if (array && (array->type == JSON_ARRAY || array->type == JSON_OBJECT))
      for (Json *item = array->child; item; item = item->next) count++;
   return count;
}

void str_init(Str *s) { memset(s, 0, sizeof *s); }

void str_free(Str *s) {
   free(s->data);
   str_init(s);
}

static void reserve(Str *s, size_t extra) {
   if (s->length + extra + 1 <= s->capacity) return;
   size_t capacity = s->capacity ? s->capacity : 256;
   while (capacity < s->length + extra + 1) capacity *= 2;
   s->data = checked(realloc(s->data, capacity));
   s->capacity = capacity;
}

void str_append(Str *s, const char *data, size_t length) {
   reserve(s, length);
   memcpy(s->data + s->length, data, length);
   s->length += length;
   s->data[s->length] = 0;
}

void str_char(Str *s, char c) { str_append(s, &c, 1); }

void str_printf(Str *s, const char *format, ...) {
   va_list args;
   va_start(args, format);
   va_list copy;
   va_copy(copy, args);
   int needed = vsnprintf(NULL, 0, format, copy);
   va_end(copy);
   if (needed > 0) {
      reserve(s, (size_t)needed);
      vsnprintf(s->data + s->length, (size_t)needed + 1, format, args);
      s->length += (size_t)needed;
   }
   va_end(args);
}

static void separate(Str *s) {
   if (s->comma) str_char(s, ',');
   s->comma = true;
}

void js_begin_object(Str *s) {
   separate(s);
   str_char(s, '{');
   s->comma = false;
}

void js_end_object(Str *s) {
   str_char(s, '}');
   s->comma = true;
}

void js_begin_array(Str *s) {
   separate(s);
   str_char(s, '[');
   s->comma = false;
}

void js_end_array(Str *s) {
   str_char(s, ']');
   s->comma = true;
}

static void quoted(Str *s, const char *value) {
   str_char(s, '"');
   for (const unsigned char *c = (const unsigned char *)(value ? value : ""); *c; c++) {
      if (*c == '"' || *c == '\\') {
         str_char(s, '\\');
         str_char(s, (char)*c);
      } else if (*c < 0x20) str_printf(s, "\\u%04x", *c);
      else str_char(s, (char)*c);
   }
   str_char(s, '"');
}

void js_key(Str *s, const char *key) {
   separate(s);
   quoted(s, key);
   str_char(s, ':');
   s->comma = false;
}

void js_string(Str *s, const char *value) {
   separate(s);
   quoted(s, value);
}

void js_number(Str *s, double value) {
   separate(s);
   if (!isfinite(value)) str_append(s, "null", 4);
   else str_printf(s, "%.17g", value);
}

void js_int(Str *s, int64_t value) {
   separate(s);
   str_printf(s, "%lld", (long long)value);
}

void js_bool(Str *s, bool value) {
   separate(s);
   str_append(s, value ? "true" : "false", value ? 4 : 5);
}

void js_null(Str *s) {
   separate(s);
   str_append(s, "null", 4);
}

void js_raw(Str *s, const char *raw) {
   separate(s);
   str_append(s, raw, strlen(raw));
}
