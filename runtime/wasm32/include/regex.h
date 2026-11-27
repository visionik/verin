#ifndef _WASM32_REGEX_H
#define _WASM32_REGEX_H

#include <stddef.h>

#define REG_EXTENDED 1
#define REG_ICASE    2
#define REG_NOSUB    4

typedef struct {
  char* pattern;
  size_t len;
  int cflags;
} regex_t;

typedef struct {
  int rm_so;
  int rm_eo;
} regmatch_t;

int regcomp(regex_t* preg, const char* regex, int cflags);
int regexec(const regex_t* preg, const char* string, size_t nmatch, regmatch_t pmatch[], int eflags);
void regfree(regex_t* preg);

#endif
