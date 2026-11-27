#ifndef _WASM32_STDIO_H
#define _WASM32_STDIO_H

#include <stdarg.h>
#include <stddef.h>

typedef struct _WasmFile FILE;
extern FILE* stdin;
extern FILE* stdout;
extern FILE* stderr;

#define SEEK_SET 0
#define SEEK_CUR 1
#define SEEK_END 2

int snprintf(char* buf, size_t size, const char* fmt, ...);
int fprintf(FILE* f, const char* fmt, ...);
int printf(const char* fmt, ...);
size_t fwrite(const void* ptr, size_t size, size_t nmemb, FILE* stream);
int putchar(int c);
int fputs(const char* s, FILE* stream);
FILE* fopen(const char* path, const char* mode);
int fclose(FILE* f);
size_t fread(void* ptr, size_t size, size_t nmemb, FILE* stream);
int fseek(FILE* f, long offset, int whence);
long ftell(FILE* f);
int remove(const char* path);

#endif
