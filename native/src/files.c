#include <stdlib.h>
#include <sys/stat.h>
#include "media.h"
#ifdef _WIN32
#include <windows.h>

static wchar_t *wide(const char *text) {
   int length = MultiByteToWideChar(CP_UTF8, 0, text, -1, NULL, 0);
   if (length <= 0) return NULL;
   wchar_t *result = malloc((size_t)length * sizeof *result);
   if (result) MultiByteToWideChar(CP_UTF8, 0, text, -1, result, length);
   return result;
}
#endif

FILE *open_file(const char *path, const char *mode) {
#ifdef _WIN32
   wchar_t *name = wide(path), *flags = wide(mode);
   FILE *file = name && flags ? _wfopen(name, flags) : NULL;
   free(name);
   free(flags);
   return file;
#else
   return fopen(path, mode);
#endif
}

bool file_identity(const char *path, int64_t *size, int64_t *modified) {
#ifdef _WIN32
   wchar_t *name = wide(path);
   struct _stat64 info;
   int failed = !name || _wstat64(name, &info);
   free(name);
   if (failed) return false;
#else
   struct stat info;
   if (stat(path, &info)) return false;
#endif
   *size = (int64_t)info.st_size;
   *modified = (int64_t)info.st_mtime;
   return true;
}
