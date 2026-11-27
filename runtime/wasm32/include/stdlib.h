#ifndef _WASM32_STDLIB_H
#define _WASM32_STDLIB_H

#include <stddef.h>

void* malloc(size_t size);
void* calloc(size_t nmemb, size_t size);
void* realloc(void* ptr, size_t size);
void free(void* ptr);
void abort(void) __attribute__((noreturn));
double strtod(const char* nptr, char** endptr);
long strtol(const char* nptr, char** endptr, int base);
long long strtoll(const char* nptr, char** endptr, int base);
unsigned long long strtoull(const char* nptr, char** endptr, int base);
int atoi(const char* nptr);
void qsort(void* base, size_t nmemb, size_t size, int (*compar)(const void*, const void*));

#endif
