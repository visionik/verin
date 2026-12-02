#include <ctype.h>
#include <math.h>
#include <regex.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#if defined(__wasm_simd128__)
#include <wasm_simd128.h>
#endif

/* Tiny host imports from JS for non-pure / rare primitives */
__attribute__((import_module("env"), import_name("verin_host_pow")))
extern double verin_host_pow(double x, double y);

__attribute__((import_module("env"), import_name("verin_host_fmt_f64")))
extern uint32_t verin_host_fmt_f64(double x, char* out, uint32_t cap);

__attribute__((import_module("env"), import_name("verin_host_regex_test")))
extern int32_t verin_host_regex_test(const char* str, uint32_t slen, const char* pat, uint32_t plen);

__attribute__((import_module("env"), import_name("verin_host_now_ms")))
extern double verin_host_now_ms(void);

__attribute__((import_module("env"), import_name("verin_host_random_bytes")))
extern void verin_host_random_bytes(uint8_t* ptr, uint32_t len);

/* =========================================================================
 * 1. O(1) Segregated-Freelist Allocator backed by WASM memory.grow
 * ========================================================================= */
extern unsigned char __heap_base;

typedef struct BlockHdr {
  uint32_t size; /* payload size (multiple of 16) */
  uint32_t bin;  /* 0..NUM_BINS-1 or 0xFFFFFFFF for large */
  uint32_t _pad0;
  uint32_t _pad1;
} BlockHdr;

typedef struct FreeNode {
  struct FreeNode* next;
} FreeNode;

#define NUM_BINS 18
static FreeNode* g_bins[NUM_BINS];
static uint32_t g_heap_cur = 0;
static uint32_t g_heap_end = 0;
static uint32_t g_heap_floor = 262144u; /* Reserve [0..256KB) for rt + user module static data & stacks */

static inline uint32_t align16(uint32_t v) { return (v + 15u) & ~15u; }

static inline uint32_t size_to_bin(uint32_t sz, uint32_t* out_cap) {
  uint32_t c = 16u;
  for (uint32_t b = 0; b < NUM_BINS; b++) {
    if (sz <= c) {
      *out_cap = c;
      return b;
    }
    c <<= 1;
  }
  *out_cap = align16(sz);
  return 0xFFFFFFFFu;
}

__attribute__((visibility("default")))
void verin_wasm_init_heap(uint32_t min_addr) {
  uint32_t base = (uint32_t)(uintptr_t)&__heap_base;
  if (min_addr > base) base = min_addr;
  if (g_heap_floor > base) base = g_heap_floor;
  base = align16(base);
  if (g_heap_cur == 0 || base > g_heap_cur) {
    g_heap_cur = base;
    uint32_t pages = (uint32_t)__builtin_wasm_memory_size(0);
    g_heap_end = pages * 65536u;
    if (g_heap_cur > g_heap_end) {
      uint32_t need = ((g_heap_cur - g_heap_end) + 65535u) / 65536u;
      if (__builtin_wasm_memory_grow(0, need) == (size_t)-1) __builtin_trap();
      g_heap_end = (uint32_t)__builtin_wasm_memory_size(0) * 65536u;
    }
  }
}

static void* bump_alloc(uint32_t total) {
  if (g_heap_cur == 0) verin_wasm_init_heap(0);
  uint32_t p = align16(g_heap_cur);
  uint32_t next = p + total;
  if (next < p) __builtin_trap();
  if (next > g_heap_end) {
    uint32_t need_bytes = next - g_heap_end;
    uint32_t need_pages = (need_bytes + 65535u) / 65536u;
    if (need_pages < 4u) need_pages = 4u;
    if (__builtin_wasm_memory_grow(0, need_pages) == (size_t)-1) __builtin_trap();
    g_heap_end = (uint32_t)__builtin_wasm_memory_size(0) * 65536u;
  }
  g_heap_cur = next;
  return (void*)(uintptr_t)p;
}

__attribute__((visibility("default")))
void* malloc(size_t size) {
  if (size == 0) size = 1;
  uint32_t cap = 0;
  uint32_t bin = size_to_bin((uint32_t)size, &cap);
  if (bin < NUM_BINS && g_bins[bin]) {
    FreeNode* node = g_bins[bin];
    g_bins[bin] = node->next;
    return (void*)node;
  }
  BlockHdr* hdr = (BlockHdr*)bump_alloc((uint32_t)sizeof(BlockHdr) + cap);
  hdr->size = cap;
  hdr->bin = bin;
  return (void*)(hdr + 1);
}

__attribute__((visibility("default")))
void* calloc(size_t nmemb, size_t size) {
  size_t total = nmemb * size;
  void* p = malloc(total);
  if (total > 0) memset(p, 0, total);
  return p;
}

__attribute__((visibility("default")))
void free(void* ptr) {
  if (!ptr) return;
  BlockHdr* hdr = ((BlockHdr*)ptr) - 1;
  if (hdr->bin < NUM_BINS) {
    FreeNode* node = (FreeNode*)ptr;
    node->next = g_bins[hdr->bin];
    g_bins[hdr->bin] = node;
  }
}

__attribute__((visibility("default")))
void* realloc(void* ptr, size_t size) {
  if (!ptr) return malloc(size);
  if (size == 0) { free(ptr); return NULL; }
  BlockHdr* hdr = ((BlockHdr*)ptr) - 1;
  if (size <= hdr->size) return ptr;
  void* np = malloc(size);
  memcpy(np, ptr, hdr->size);
  free(ptr);
  return np;
}

void abort(void) { __builtin_trap(); }

/* =========================================================================
 * 2. String & Memory Primitives (uses WASM bulk-memory instructions)
 * ========================================================================= */
void* memcpy(void* dst, const void* src, size_t n) {
  return __builtin_memcpy(dst, src, n);
}

void* memmove(void* dst, const void* src, size_t n) {
  return __builtin_memmove(dst, src, n);
}

void* memset(void* dst, int c, size_t n) {
  return __builtin_memset(dst, c, n);
}

__attribute__((visibility("default")))
int memcmp(const void* s1, const void* s2, size_t n) {
  const uint8_t* a = (const uint8_t*)s1;
  const uint8_t* b = (const uint8_t*)s2;
  size_t i = 0;
#if defined(__wasm_simd128__)
  for (; i + 16 <= n; i += 16) {
    v128_t va = wasm_v128_load(a + i);
    v128_t vb = wasm_v128_load(b + i);
    int32_t mask = wasm_i8x16_bitmask(wasm_i8x16_eq(va, vb));
    if (mask != 0xffff) {
      int diff = __builtin_ctz((unsigned)(~mask & 0xffff));
      return (int)a[i + (size_t)diff] - (int)b[i + (size_t)diff];
    }
  }
#endif
  for (; i < n; i++) {
    if (a[i] != b[i]) return (int)a[i] - (int)b[i];
  }
  return 0;
}

void* memchr(const void* s, int c, size_t n) {
  const uint8_t* p = (const uint8_t*)s;
  uint8_t target = (uint8_t)c;
  size_t i = 0;
#if defined(__wasm_simd128__)
  if (n >= 16) {
    v128_t vtarget = wasm_i8x16_splat((int8_t)target);
    for (; i + 16 <= n; i += 16) {
      v128_t chunk = wasm_v128_load(p + i);
      int32_t mask = wasm_i8x16_bitmask(wasm_i8x16_eq(chunk, vtarget));
      if (mask != 0) {
        return (void*)(p + i + (size_t)__builtin_ctz((unsigned)mask));
      }
    }
  }
#endif
  for (; i < n; i++) {
    if (p[i] == target) return (void*)(p + i);
  }
  return NULL;
}

size_t strlen(const char* s) {
  const char* p = s;
#if defined(__wasm_simd128__)
  while (((uintptr_t)p & 15u) != 0) {
    if (*p == '\0') return (size_t)(p - s);
    p++;
  }
  v128_t zero = wasm_i8x16_splat(0);
  for (;;) {
    v128_t chunk = wasm_v128_load(p);
    int32_t mask = wasm_i8x16_bitmask(wasm_i8x16_eq(chunk, zero));
    if (mask != 0) return (size_t)(p - s) + (size_t)__builtin_ctz((unsigned)mask);
    p += 16;
  }
#else
  while (*p) p++;
  return (size_t)(p - s);
#endif
}

int strcmp(const char* s1, const char* s2) {
  while (*s1 && *s1 == *s2) { s1++; s2++; }
  return (int)(uint8_t)*s1 - (int)(uint8_t)*s2;
}

int strncmp(const char* s1, const char* s2, size_t n) {
  for (size_t i = 0; i < n; i++) {
    if (s1[i] != s2[i] || s1[i] == '\0') return (int)(uint8_t)s1[i] - (int)(uint8_t)s2[i];
  }
  return 0;
}

char* strchr(const char* s, int c) {
  char tc = (char)c;
  for (; *s; s++) if (*s == tc) return (char*)s;
  return tc == '\0' ? (char*)s : NULL;
}

char* strcpy(char* dst, const char* src) {
  char* d = dst;
  while ((*d++ = *src++) != '\0') {}
  return dst;
}

char* strstr(const char* haystack, const char* needle) {
  if (!*needle) return (char*)haystack;
  size_t nlen = strlen(needle);
  for (const char* p = haystack; *p; p++) {
    if (*p == *needle && memcmp(p, needle, nlen) == 0) return (char*)p;
  }
  return NULL;
}

/* =========================================================================
 * 3. Math Primitives
 * ========================================================================= */
double round(double x) {
  return x >= 0.0 ? __builtin_floor(x + 0.5) : __builtin_ceil(x - 0.5);
}

double fmod(double x, double y) {
  if (y == 0.0 || isnan(x) || isnan(y) || isinf(x)) return NAN;
  if (isinf(y)) return x;
  return x - __builtin_trunc(x / y) * y;
}

double pow(double x, double y) {
  if (y == 0.0) return 1.0;
  if (y == 1.0) return x;
  if (y == 2.0) return x * x;
  if (y == 0.5 && x >= 0.0) return __builtin_sqrt(x);
  int iy = (int)y;
  if ((double)iy == y && iy >= 0 && iy <= 64) {
    double r = 1.0, b = x;
    unsigned int e = (unsigned int)iy;
    while (e) {
      if (e & 1u) r *= b;
      b *= b;
      e >>= 1;
    }
    return r;
  }
  return verin_host_pow(x, y);
}

__attribute__((visibility("default")))
double exp2(double x) {
  return pow(2.0, x);
}

/* =========================================================================
 * 4. Number Parsing (strtod / strtol / strtoll / strtoull / atoi)
 * ========================================================================= */
static double pow10_pos(int e) {
  double r = 1.0, b = 10.0;
  while (e > 0) {
    if (e & 1) r *= b;
    b *= b;
    e >>= 1;
  }
  return r;
}

double strtod(const char* nptr, char** endptr) {
  const char* p = nptr;
  while (isspace((unsigned char)*p)) p++;
  int neg = 0;
  if (*p == '-') { neg = 1; p++; }
  else if (*p == '+') p++;

  const char* start = p;
  double val = 0.0;
  while (isdigit((unsigned char)*p)) {
    val = val * 10.0 + (double)(*p - '0');
    p++;
  }
  int frac_digits = 0;
  if (*p == '.') {
    p++;
    double frac = 0.0;
    double scale = 1.0;
    while (isdigit((unsigned char)*p)) {
      if (frac_digits < 18) {
        frac = frac * 10.0 + (double)(*p - '0');
        scale *= 10.0;
      }
      frac_digits++;
      p++;
    }
    if (scale > 1.0) val += frac / scale;
  }
  if (p == start || (p == start + 1 && *start == '.')) {
    if (endptr) *endptr = (char*)nptr;
    return 0.0;
  }
  if (*p == 'e' || *p == 'E') {
    const char* ep = p + 1;
    int eneg = 0;
    if (*ep == '-') { eneg = 1; ep++; }
    else if (*ep == '+') ep++;
    if (isdigit((unsigned char)*ep)) {
      int expv = 0;
      while (isdigit((unsigned char)*ep)) {
        if (expv < 1000) expv = expv * 10 + (*ep - '0');
        ep++;
      }
      p = ep;
      if (expv > 308) {
        val = eneg ? 0.0 : INFINITY;
      } else if (eneg) {
        val /= pow10_pos(expv);
      } else {
        val *= pow10_pos(expv);
      }
    }
  }
  if (endptr) *endptr = (char*)p;
  return neg ? -val : val;
}

static int digit_val(int c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'z') return 10 + (c - 'a');
  if (c >= 'A' && c <= 'Z') return 10 + (c - 'A');
  return 99;
}

unsigned long long strtoull(const char* nptr, char** endptr, int base) {
  const char* p = nptr;
  while (isspace((unsigned char)*p)) p++;
  int neg = 0;
  if (*p == '-') { neg = 1; p++; }
  else if (*p == '+') p++;
  if (base == 0) {
    if (p[0] == '0' && (p[1] == 'x' || p[1] == 'X')) { base = 16; p += 2; }
    else if (p[0] == '0') { base = 8; p++; }
    else base = 10;
  } else if (base == 16 && p[0] == '0' && (p[1] == 'x' || p[1] == 'X')) {
    p += 2;
  }
  const char* start = p;
  unsigned long long acc = 0;
  while (*p) {
    int d = digit_val((unsigned char)*p);
    if (d >= base) break;
    acc = acc * (unsigned long long)base + (unsigned long long)d;
    p++;
  }
  if (endptr) *endptr = (char*)(p == start ? nptr : p);
  return neg ? (0ULL - acc) : acc;
}

long long strtoll(const char* nptr, char** endptr, int base) {
  const char* p = nptr;
  while (isspace((unsigned char)*p)) p++;
  int neg = 0;
  if (*p == '-') { neg = 1; p++; }
  else if (*p == '+') p++;
  char* ep = NULL;
  unsigned long long u = strtoull(p, &ep, base);
  if (endptr) *endptr = (ep == p) ? (char*)nptr : ep;
  return neg ? -(long long)u : (long long)u;
}

long strtol(const char* nptr, char** endptr, int base) {
  return (long)strtoll(nptr, endptr, base);
}

int atoi(const char* nptr) { return (int)strtoll(nptr, NULL, 10); }

void qsort(void* base, size_t nmemb, size_t size, int (*compar)(const void*, const void*)) {
  if (nmemb < 2 || size == 0) return;
  uint8_t* a = (uint8_t*)base;
  uint8_t* tmp = (uint8_t*)malloc(size);
  for (size_t i = 1; i < nmemb; i++) {
    memcpy(tmp, a + i * size, size);
    size_t j = i;
    while (j > 0 && compar(a + (j - 1) * size, tmp) > 0) {
      memcpy(a + j * size, a + (j - 1) * size, size);
      j--;
    }
    memcpy(a + j * size, tmp, size);
  }
  free(tmp);
}

/* =========================================================================
 * 5. Minimal stdio (snprintf + /dev/urandom fopen/fread)
 * ========================================================================= */
struct _WasmFile { int kind; };
static struct _WasmFile g_stdin  = { 0 };
static struct _WasmFile g_stdout = { 1 };
static struct _WasmFile g_stderr = { 2 };
static struct _WasmFile g_urandom = { 3 };
FILE* stdin  = &g_stdin;
FILE* stdout = &g_stdout;
FILE* stderr = &g_stderr;

static int fmt_u64(char* out, uint64_t v, int base, int zero_pad, int width) {
  static const char DIG[] = "0123456789abcdef";
  char rev[32];
  int n = 0;
  if (v == 0) rev[n++] = '0';
  else while (v > 0) { rev[n++] = DIG[v % (uint64_t)base]; v /= (uint64_t)base; }
  int pad = width > n ? width - n : 0;
  int k = 0;
  char pc = zero_pad ? '0' : ' ';
  for (int i = 0; i < pad; i++) out[k++] = pc;
  for (int i = n - 1; i >= 0; i--) out[k++] = rev[i];
  return k;
}

static int fmt_i64(char* out, int64_t v, int zero_pad, int width) {
  int k = 0;
  uint64_t uv;
  if (v < 0) {
    out[k++] = '-';
    uv = (uint64_t)(-(v + 1)) + 1ULL;
    if (width > 0) width--;
  } else {
    uv = (uint64_t)v;
  }
  return k + fmt_u64(out + k, uv, 10, zero_pad, width);
}

int snprintf(char* buf, size_t size, const char* fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  size_t pos = 0;
  #define EMIT_CH(ch) do { if (size > 0 && pos + 1 < size) buf[pos] = (ch); pos++; } while (0)
  for (const char* p = fmt; *p; p++) {
    if (*p != '%') { EMIT_CH(*p); continue; }
    p++;
    if (*p == '%') { EMIT_CH('%'); continue; }
    int zero_pad = 0;
    if (*p == '0') { zero_pad = 1; p++; }
    int width = 0;
    while (isdigit((unsigned char)*p)) { width = width * 10 + (*p - '0'); p++; }
    int prec = -1;
    if (*p == '.') {
      p++;
      prec = 0;
      if (*p == '*') { prec = va_arg(ap, int); p++; }
      else while (isdigit((unsigned char)*p)) { prec = prec * 10 + (*p - '0'); p++; }
    }
    int lcount = 0;
    while (*p == 'l') { lcount++; p++; }
    if (*p == 'z') { lcount = 1; p++; }

    char tmp[96];
    int n = 0;
    if (*p == 's') {
      const char* s = va_arg(ap, const char*);
      if (!s) s = "(null)";
      size_t sl = strlen(s);
      if (prec >= 0 && (size_t)prec < sl) sl = (size_t)prec;
      for (size_t i = 0; i < sl; i++) EMIT_CH(s[i]);
      continue;
    } else if (*p == 'c') {
      EMIT_CH((char)va_arg(ap, int));
      continue;
    } else if (*p == 'd' || *p == 'i') {
      int64_t v = (lcount >= 2) ? va_arg(ap, long long) : (lcount == 1 ? (int64_t)va_arg(ap, long) : (int64_t)va_arg(ap, int));
      n = fmt_i64(tmp, v, zero_pad, width);
    } else if (*p == 'u') {
      uint64_t v = (lcount >= 2) ? va_arg(ap, unsigned long long) : (lcount == 1 ? (uint64_t)va_arg(ap, unsigned long) : (uint64_t)va_arg(ap, unsigned int));
      n = fmt_u64(tmp, v, 10, zero_pad, width);
    } else if (*p == 'x' || *p == 'X') {
      uint64_t v = (lcount >= 2) ? va_arg(ap, unsigned long long) : (lcount == 1 ? (uint64_t)va_arg(ap, unsigned long) : (uint64_t)va_arg(ap, unsigned int));
      n = fmt_u64(tmp, v, 16, zero_pad, width);
    } else if (*p == 'f' || *p == 'g' || *p == 'G') {
      double d = va_arg(ap, double);
      if (*p == 'f' && prec == 0 && d >= -9007199254740992.0 && d <= 9007199254740992.0) {
        n = fmt_i64(tmp, (int64_t)d, 0, 0);
      } else if (d == (double)(int64_t)d && d >= -9007199254740992.0 && d <= 9007199254740992.0 && !(d == 0.0 && __builtin_signbit(d))) {
        n = fmt_i64(tmp, (int64_t)d, 0, 0);
      } else {
        n = (int)verin_host_fmt_f64(d, tmp, sizeof(tmp));
      }
    }
    for (int i = 0; i < n; i++) EMIT_CH(tmp[i]);
  }
  #undef EMIT_CH
  if (size > 0) buf[pos < size ? pos : size - 1] = '\0';
  va_end(ap);
  return (int)pos;
}

int fprintf(FILE* f, const char* fmt, ...) { (void)f; (void)fmt; return 0; }
int printf(const char* fmt, ...) { (void)fmt; return 0; }
size_t fwrite(const void* ptr, size_t size, size_t nmemb, FILE* stream) { (void)ptr; (void)size; (void)stream; return nmemb; }
int putchar(int c) { return c; }
int fputs(const char* s, FILE* stream) { (void)s; (void)stream; return 0; }
FILE* fopen(const char* path, const char* mode) {
  (void)mode;
  if (path && strcmp(path, "/dev/urandom") == 0) return &g_urandom;
  return NULL;
}
int fclose(FILE* f) { (void)f; return 0; }
size_t fread(void* ptr, size_t size, size_t nmemb, FILE* stream) {
  if (stream == &g_urandom) {
    verin_host_random_bytes((uint8_t*)ptr, (uint32_t)(size * nmemb));
    return nmemb;
  }
  return 0;
}
int fseek(FILE* f, long offset, int whence) { (void)f; (void)offset; (void)whence; return -1; }
long ftell(FILE* f) { (void)f; return -1; }
int remove(const char* path) { (void)path; return -1; }

/* =========================================================================
 * 6. Regex & Time Primitives
 * ========================================================================= */
int regcomp(regex_t* preg, const char* regex, int cflags) {
  size_t n = strlen(regex);
  preg->pattern = (char*)malloc(n + 1);
  memcpy(preg->pattern, regex, n + 1);
  preg->len = n;
  preg->cflags = cflags;
  return 0;
}

int regexec(const regex_t* preg, const char* string, size_t nmatch, regmatch_t pmatch[], int eflags) {
  (void)nmatch; (void)pmatch; (void)eflags;
  if (!preg || !preg->pattern) return 1;
  int32_t matched = verin_host_regex_test(string, (uint32_t)strlen(string), preg->pattern, (uint32_t)preg->len);
  return matched ? 0 : 1;
}

void regfree(regex_t* preg) {
  if (preg && preg->pattern) { free(preg->pattern); preg->pattern = NULL; }
}

int clock_gettime(int clk_id, struct timespec* tp) {
  (void)clk_id;
  double ms = verin_host_now_ms();
  int64_t sec = (int64_t)(ms / 1000.0);
  long nsec = (long)((ms - (double)sec * 1000.0) * 1000000.0);
  tp->tv_sec = sec;
  tp->tv_nsec = nsec;
  return 0;
}

time_t time(time_t* tloc) {
  time_t s = (time_t)(verin_host_now_ms() / 1000.0);
  if (tloc) *tloc = s;
  return s;
}

struct tm* gmtime_r(const time_t* timep, struct tm* res) {
  int64_t t = *timep;
  int64_t days = t / 86400;
  int64_t rem = t % 86400;
  if (rem < 0) { rem += 86400; days--; }
  res->tm_hour = (int)(rem / 3600);
  res->tm_min  = (int)((rem % 3600) / 60);
  res->tm_sec  = (int)(rem % 60);
  /* Howard Hinnant civil-from-days algorithm */
  int64_t z = days + 719468;
  int64_t era = (z >= 0 ? z : z - 146096) / 146097;
  uint64_t doe = (uint64_t)(z - era * 146097);
  uint64_t yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
  int64_t y = (int64_t)yoe + era * 400;
  uint64_t doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
  uint64_t mp = (5 * doy + 2) / 153;
  uint64_t d = doy - (153 * mp + 2) / 5 + 1;
  uint64_t m = mp < 10 ? mp + 3 : mp - 9;
  y += (m <= 2);
  res->tm_year = (int)(y - 1900);
  res->tm_mon  = (int)(m - 1);
  res->tm_mday = (int)d;
  res->tm_wday = (int)((days + 4) % 7);
  if (res->tm_wday < 0) res->tm_wday += 7;
  res->tm_yday = (int)doy;
  res->tm_isdst = 0;
  return res;
}

/* =========================================================================
 * 7. JS ↔ WASM Boundary Helpers (read/write VerinStr directly in linear memory)
 * ========================================================================= */
#include "verin_rt.h"

__attribute__((visibility("default")))
uint32_t verin_wasm_str_ptr(VerinVal v) {
  VerinStr* s = (VerinStr*)(uintptr_t)(v & VERIN_PTR_MASK);
  return (uint32_t)(uintptr_t)s->ptr;
}

__attribute__((visibility("default")))
uint32_t verin_wasm_str_len(VerinVal v) {
  VerinStr* s = (VerinStr*)(uintptr_t)(v & VERIN_PTR_MASK);
  return s->len;
}

__attribute__((visibility("default")))
uint32_t verin_wasm_tbuf_ptr(VerinVal v) {
  VerinTypedBuf* tb = (VerinTypedBuf*)(uintptr_t)(v & VERIN_PTR_MASK);
  return (uint32_t)(uintptr_t)tb->data;
}

__attribute__((visibility("default")))
uint32_t verin_wasm_tbuf_len(VerinVal v) {
  VerinTypedBuf* tb = (VerinTypedBuf*)(uintptr_t)(v & VERIN_PTR_MASK);
  return tb->len;
}

__attribute__((visibility("default")))
uint32_t verin_wasm_alloc_bytes(uint32_t len) {
  return (uint32_t)(uintptr_t)malloc(len ? len : 1u);
}

__attribute__((visibility("default")))
void verin_wasm_free_bytes(uint32_t ptr) {
  free((void*)(uintptr_t)ptr);
}

__attribute__((visibility("default")))
VerinVal verin_wasm_make_str(VerinRtHeader* h, const char* ptr, uint32_t len) {
  return verin_promote(h, verin_str_lit(h, ptr, len));
}
