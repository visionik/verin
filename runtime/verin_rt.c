#define _POSIX_C_SOURCE 200809L
#include "verin_rt.h"

#include <ctype.h>
#include <math.h>
#include <regex.h>
#if !defined(__wasm__)
#include <setjmp.h>
#endif
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#if defined(__wasm_simd128__)
#include <wasm_simd128.h>
#elif defined(__SSE2__)
#include <immintrin.h>
#endif

/* ===================== Inline NaN-boxing helpers (declared in verin_rt.h) ===================== */

VerinVal verin_box_f64(double d) {
  uint64_t u;
  memcpy(&u, &d, sizeof(u));
  if ((u & VERIN_QNAN_MASK) == VERIN_QNAN_MASK) {
    u = 0x7ff8000000000000ULL; /* canonical positive quiet NaN */
  }
  return u;
}

static __attribute__((noinline, cold)) double verin_unbox_f64_slow(VerinVal v) {
  if (verin_is_bool(v)) return (v == VERIN_TRUE) ? 1.0 : 0.0;
  if (verin_is_null(v)) return 0.0;
  if (verin_is_str(v)) {
    VerinStr* s = verin_as_str(v);
    if (s->len == 0) return 0.0;
    if (__builtin_expect(s->len <= 15u, 1)) {
      uint32_t i = 0;
      bool neg = false;
      if (s->ptr[0] == '-') { neg = true; i = 1u; }
      else if (s->ptr[0] == '+') { i = 1u; }
      if (i < s->len && (uint8_t)(s->ptr[i] - '0') < 10u) {
        uint64_t acc = 0;
        uint32_t j = i;
        while (j < s->len && (uint8_t)(s->ptr[j] - '0') < 10u) {
          acc = acc * 10ULL + (uint64_t)(s->ptr[j] - '0');
          j++;
        }
        if (j == s->len) return neg ? -(double)acc : (double)acc;
      }
    }
    char buf[64];
    size_t n = s->len < sizeof(buf) - 1 ? s->len : sizeof(buf) - 1;
    memcpy(buf, s->ptr, n);
    buf[n] = '\0';
    char* end = NULL;
    double d = strtod(buf, &end);
    return (end != buf) ? d : NAN;
  }
  return NAN;
}

double verin_unbox_f64(VerinVal v) {
  if (__builtin_expect(verin_is_num(v), 1)) {
    double d;
    memcpy(&d, &v, sizeof(d));
    return d;
  }
  return verin_unbox_f64_slow(v);
}

int32_t verin_unbox_i32(VerinVal v) {
  double d = verin_unbox_f64(v);
  if (!isfinite(d)) return 0;
  return (int32_t)d;
}

int32_t verin_is_truthy(VerinVal v) {
  if (verin_is_null(v) || v == VERIN_FALSE) return 0;
  if (v == VERIN_TRUE) return 1;
  if (verin_is_num(v)) {
    double d;
    memcpy(&d, &v, sizeof(d));
    return (d != 0.0 && !isnan(d)) ? 1 : 0;
  }
  if (verin_is_str(v)) return verin_as_str(v)->len > 0 ? 1 : 0;
  return 1;
}

/* ===================== Fast Bump Arena ===================== */

#define VERIN_ARENA_DEFAULT_CAP (4u * 1024u)
#define VERIN_SIMD_ALIGN 64u
#define VERIN_SIMD_GUARD 64u

static inline void* verin_simd_malloc(size_t size) {
  if (size == 0) size = 1u;
#if defined(__wasm__) || defined(_WIN32)
  return malloc(size);
#else
  void* p = NULL;
  if (posix_memalign(&p, VERIN_SIMD_ALIGN, size) != 0) return NULL;
  return p;
#endif
}

static inline void* verin_simd_calloc(size_t size) {
  void* p = verin_simd_malloc(size);
  if (p) memset(p, 0, size);
  return p;
}

static VerinArenaSlab VERIN_EMPTY_SLAB = { NULL, 0, 0 };

static __attribute__((noinline, cold)) VerinArenaSlab* verin_slab_new(size_t cap) {
  /* #20 Phase 1: 64B-aligned arena slab + 64B zeroed slab guard zone past s->cap */
  size_t total = sizeof(VerinArenaSlab) + cap + VERIN_SIMD_GUARD;
  VerinArenaSlab* s = (VerinArenaSlab*)verin_simd_malloc(total);
  if (!s) abort();
  s->next = NULL;
  s->cap = cap;
  s->used = 0;
  memset(s->data + cap, 0, VERIN_SIMD_GUARD);
  return s;
}

static void* verin_arena_alloc_aligned(VerinArena* a, size_t size, size_t align) {
  size = (size + 7u) & ~7u;
  if (align < 8u) align = 8u;
  VerinArenaSlab* cur = a->cur;
  uintptr_t base = (uintptr_t)(cur->data + cur->used);
  size_t pad = (size_t)((align - (base & (align - 1u))) & (align - 1u));
  if (__builtin_expect(cur->used + pad + size > cur->cap, 0)) {
    size_t req = size + align;
    if (cur == &VERIN_EMPTY_SLAB) {
      size_t cap = req > VERIN_ARENA_DEFAULT_CAP ? req : VERIN_ARENA_DEFAULT_CAP;
      VerinArenaSlab* ns = verin_slab_new(cap);
      a->head = ns;
      a->cur = ns;
      cur = ns;
    } else {
      size_t next_cap = cur->cap * 2u;
      if (next_cap < req) next_cap = req;
      VerinArenaSlab* ns = verin_slab_new(next_cap);
      cur->next = ns;
      a->cur = ns;
      cur = ns;
    }
    base = (uintptr_t)(cur->data + cur->used);
    pad = (size_t)((align - (base & (align - 1u))) & (align - 1u));
  }
  void* p = cur->data + cur->used + pad;
  cur->used += pad + size;
  return p;
}

static void* verin_arena_alloc(VerinArena* a, size_t size) {
  size = (size + 7u) & ~7u;
  VerinArenaSlab* cur = a->cur;
  if (__builtin_expect(cur->used + size > cur->cap, 0)) {
    if (cur == &VERIN_EMPTY_SLAB) {
      size_t cap = size > VERIN_ARENA_DEFAULT_CAP ? size : VERIN_ARENA_DEFAULT_CAP;
      VerinArenaSlab* ns = verin_slab_new(cap);
      a->head = ns;
      a->cur = ns;
      cur = ns;
    } else {
      size_t next_cap = cur->cap * 2u;
      if (next_cap < size) next_cap = size;
      VerinArenaSlab* ns = verin_slab_new(next_cap);
      cur->next = ns;
      a->cur = ns;
      cur = ns;
    }
  }
  void* p = cur->data + cur->used;
  cur->used += size;
  return p;
}

void verin_rt_init(VerinRtHeader* h, int32_t initial_state_id, int32_t fuel_limit, uint8_t fast_mode) {
  memset(h, 0, sizeof(*h));
  h->state_id = initial_state_id;
  h->fuel_limit = fuel_limit > 0 ? fuel_limit : 1000000;
  h->fuel_remaining = h->fuel_limit;
  h->pending_target_id = -1;
  h->check_invariants = fast_mode ? 0 : 1;
  h->record_journal = fast_mode ? 0 : 1;
  h->lazy_snapshots = fast_mode ? 1 : 0;
  h->output = VERIN_NULL;
  h->subject = VERIN_NULL;
  h->pending_args = VERIN_NULL;
  h->arena.head = &VERIN_EMPTY_SLAB;
  h->arena.cur = &VERIN_EMPTY_SLAB;
}

static void verin_release(VerinVal v);

static __attribute__((noinline, cold)) void verin_rt_reset_step_slow(VerinRtHeader* h) {
  if (h->defer_len > 0) {
    for (uint32_t i = 0; i < h->defer_len; i++) verin_release(h->defer_free[i]);
    h->defer_len = 0;
  }
  VerinArenaSlab* head = h->arena.head;
  if (head->next != NULL) {
    VerinArenaSlab* s = head->next;
    while (s) {
      VerinArenaSlab* nxt = s->next;
      free(s);
      s = nxt;
    }
    head->next = NULL;
    h->arena.cur = head;
  }
}

void verin_rt_reset_step(VerinRtHeader* h) {
  VerinArenaSlab* head = h->arena.head;
  if (__builtin_expect((h->defer_len != 0) | (head->next != NULL), 0)) {
    verin_rt_reset_step_slow(h);
  }
  if (head->used != 0) head->used = 0;
  h->fuel_remaining = h->fuel_limit;
  h->pending_target_id = -1;
  h->pending_args = VERIN_NULL;
  h->subject = VERIN_NULL;
  h->emits.len = 0;
  if (__builtin_expect(h->extra != NULL, 0)) {
    h->extra->transition_seq++;
    h->extra->within_deadline_ns = 0;
  }
}

void verin_rt_destroy(VerinRtHeader* h) {
  verin_release(h->output);
  h->output = VERIN_NULL;
  if (h->extra) {
    for (uint32_t i = 0; i < h->extra->tx_len; i++) {
      VerinTxFrame* f = &h->extra->tx_stack[i];
      if (f->saved_durable && f->durable_size > 0) {
        const VerinVal* vals = (const VerinVal*)f->saved_durable;
        size_t nvals = f->durable_size / sizeof(VerinVal);
        for (size_t j = 0; j < nvals; j++) verin_release(vals[j]);
      }
      free(f->saved_durable);
    }
    free(h->extra->tx_stack);
    free(h->extra->journal);
    for (uint32_t i = 0; i < h->extra->postponed_len; i++) {
      for (uint32_t j = 0; j < h->extra->postponed[i].argc; j++) {
        verin_release(h->extra->postponed[i].args[j]);
      }
    }
    free(h->extra->postponed);
    free(h->extra);
    h->extra = NULL;
  }
  if (h->defer_len > 0) {
    for (uint32_t i = 0; i < h->defer_len; i++) verin_release(h->defer_free[i]);
    h->defer_len = 0;
  }
  free(h->defer_free);
  h->defer_free = NULL;
  h->defer_cap = 0;
  VerinArenaSlab* s = h->arena.head;
  if (s && s != &VERIN_EMPTY_SLAB) {
    while (s) {
      VerinArenaSlab* nxt = s->next;
      free(s);
      s = nxt;
    }
  }
  free(h->emits.items);
  h->arena.head = NULL;
  h->arena.cur = NULL;
  h->emits.items = NULL;
  h->emits.len = 0;
  h->emits.cap = 0;
}

void verin_trap_fuel(VerinRtHeader* h) {
#if !defined(__wasm__)
  if (h && h->extra && h->extra->trap_jmp) {
    snprintf(h->extra->trap_msg, sizeof(h->extra->trap_msg), "Fuel budget exceeded");
    longjmp(*(jmp_buf*)h->extra->trap_jmp, 1);
  }
#else
  (void)h;
#endif
  fprintf(stderr, "Verin runtime error: Fuel budget exceeded\n");
  abort();
}

void verin_trap_invariant(VerinRtHeader* h, int32_t idx) {
#if !defined(__wasm__)
  if (h && h->extra && h->extra->trap_jmp) {
    snprintf(h->extra->trap_msg, sizeof(h->extra->trap_msg), "Invariant #%d violated in state %d", idx + 1, h->state_id);
    longjmp(*(jmp_buf*)h->extra->trap_jmp, 2);
  }
#endif
  fprintf(stderr, "Verin runtime error: Invariant #%d violated in state %d\n", idx + 1, h ? h->state_id : -1);
  abort();
}

/* ===================== Strings (Zero-Copy Slices + SIMD memchr) ===================== */

static inline uint32_t fnv1a_32(const char* p, uint32_t len) {
  uint32_t h = 2166136261u;
  for (uint32_t i = 0; i < len; i++) {
    h ^= (uint8_t)p[i];
    h *= 16777619u;
  }
  return h ? h : 1u;
}

static inline bool is_all_ascii(const char* p, uint32_t len) {
  uint32_t i = 0;
#if defined(__wasm_simd128__)
  for (; i + 16u <= len; i += 16u) {
    if (wasm_i8x16_bitmask(wasm_v128_load(p + i)) != 0) return false;
  }
#elif defined(__AVX2__)
  for (; i + 32u <= len; i += 32u) {
    if (_mm256_movemask_epi8(_mm256_loadu_si256((const __m256i*)(p + i))) != 0) return false;
  }
#elif defined(__SSE2__)
  for (; i + 16u <= len; i += 16u) {
    if (_mm_movemask_epi8(_mm_loadu_si128((const __m128i*)(p + i))) != 0) return false;
  }
#endif
  uint8_t acc = 0;
  for (; i < len; i++) acc |= (uint8_t)p[i];
  return (acc & 0x80u) == 0;
}

static VerinStr* verin_str_alloc_arena(VerinRtHeader* h, const char* ptr, uint32_t len, uint32_t flags) {
  VerinStr* s = (VerinStr*)verin_arena_alloc(&h->arena, sizeof(VerinStr));
  s->rc = 1;
  s->len = len;
  s->flags = flags | VERIN_STR_ARENA;
  s->hash = 0;
  s->ptr = ptr;
  return s;
}

static VerinStr* verin_str_copy_arena(VerinRtHeader* h, const char* ptr, uint32_t len) {
  uint8_t* mem = (uint8_t*)verin_arena_alloc(&h->arena, sizeof(VerinStr) + (size_t)len + 1u);
  VerinStr* s = (VerinStr*)mem;
  char* buf = (char*)(mem + sizeof(VerinStr));
  if (len > 0) memcpy(buf, ptr, len);
  buf[len] = '\0';
  s->rc = 1;
  s->len = len;
  s->flags = (is_all_ascii(buf, len) ? VERIN_STR_ASCII : 0u) | VERIN_STR_ARENA;
  s->hash = 0;
  s->ptr = buf;
  return s;
}

VerinVal verin_str_lit(VerinRtHeader* h, const char* ptr, uint32_t len) {
  VerinStr* s = verin_str_alloc_arena(h, ptr, len, is_all_ascii(ptr, len) ? VERIN_STR_ASCII : 0u);
  return verin_tag_ptr(VERIN_TAG_STR, s);
}

static inline uint32_t verin_str_hash(VerinStr* s) {
  if (__builtin_expect(s->hash == 0, 0)) s->hash = fnv1a_32(s->ptr, s->len);
  return s->hash;
}

static inline bool verin_str_eq(VerinStr* a, VerinStr* b) {
  if (a == b) return true;
  if (a->len != b->len) return false;
  if (a->ptr == b->ptr) return true;
  if (a->hash && b->hash && a->hash != b->hash) return false;
  return a->len == 0 || memcmp(a->ptr, b->ptr, a->len) == 0;
}

static const VerinStr VERIN_EMPTY_STR = { 1, 0, VERIN_STR_ASCII | VERIN_STR_STATIC, 2166136261u, "" };
static const char VERIN_ASCII_BYTES_RO[256] = {
  0,0,1,0,2,0,3,0,4,0,5,0,6,0,7,0,8,0,9,0,10,0,11,0,12,0,13,0,14,0,15,0,
  16,0,17,0,18,0,19,0,20,0,21,0,22,0,23,0,24,0,25,0,26,0,27,0,28,0,29,0,30,0,31,0,
  32,0,33,0,34,0,35,0,36,0,37,0,38,0,39,0,40,0,41,0,42,0,43,0,44,0,45,0,46,0,47,0,
  48,0,49,0,50,0,51,0,52,0,53,0,54,0,55,0,56,0,57,0,58,0,59,0,60,0,61,0,62,0,63,0,
  64,0,65,0,66,0,67,0,68,0,69,0,70,0,71,0,72,0,73,0,74,0,75,0,76,0,77,0,78,0,79,0,
  80,0,81,0,82,0,83,0,84,0,85,0,86,0,87,0,88,0,89,0,90,0,91,0,92,0,93,0,94,0,95,0,
  96,0,97,0,98,0,99,0,100,0,101,0,102,0,103,0,104,0,105,0,106,0,107,0,108,0,109,0,110,0,111,0,
  112,0,113,0,114,0,115,0,116,0,117,0,118,0,119,0,120,0,121,0,122,0,123,0,124,0,125,0,126,0,127,0
};
#define V_ACH(c) { 1u, 1u, VERIN_STR_ASCII | VERIN_STR_STATIC, (uint32_t)((2166136261u ^ (uint32_t)(c)) * 16777619u), &VERIN_ASCII_BYTES_RO[(c) * 2] }
#define V_ACH8(b) V_ACH(b), V_ACH((b)+1), V_ACH((b)+2), V_ACH((b)+3), V_ACH((b)+4), V_ACH((b)+5), V_ACH((b)+6), V_ACH((b)+7)
const VerinStr VERIN_ASCII_CHARS_RO[128] = {
  V_ACH8(0),   V_ACH8(8),   V_ACH8(16),  V_ACH8(24),
  V_ACH8(32),  V_ACH8(40),  V_ACH8(48),  V_ACH8(56),
  V_ACH8(64),  V_ACH8(72),  V_ACH8(80),  V_ACH8(88),
  V_ACH8(96),  V_ACH8(104), V_ACH8(112), V_ACH8(120)
};
#undef V_ACH8
#undef V_ACH

static inline VerinVal verin_ascii_char_val(uint8_t c) {
  return verin_tag_ptr(VERIN_TAG_STR, (void*)&VERIN_ASCII_CHARS_RO[c]);
}
static inline VerinVal verin_str_byte1(VerinRtHeader* h, const char* p, uint32_t ascii_flag) {
  uint8_t b = (uint8_t)*p;
  if (__builtin_expect(b < 128u, 1)) return verin_ascii_char_val(b);
  return verin_tag_ptr(VERIN_TAG_STR, verin_str_alloc_arena(h, p, 1, ascii_flag));
}
static const VerinStr VERIN_TRUE_STR  = { 1, 4, VERIN_STR_ASCII | VERIN_STR_STATIC, 1303515621u, "true" };
static const VerinStr VERIN_FALSE_STR = { 1, 5, VERIN_STR_ASCII | VERIN_STR_STATIC, 184981856u,  "false" };
static const VerinStr VERIN_OBJ_STR   = { 1, 8, VERIN_STR_ASCII | VERIN_STR_STATIC, 2609197493u, "[object]" };
static const VerinStr VERIN_TY_NULL   = { 1, 4, VERIN_STR_ASCII | VERIN_STR_STATIC, 0u, "null" };
static const VerinStr VERIN_TY_BOOL   = { 1, 4, VERIN_STR_ASCII | VERIN_STR_STATIC, 0u, "bool" };
static const VerinStr VERIN_TY_NUM    = { 1, 6, VERIN_STR_ASCII | VERIN_STR_STATIC, 0u, "number" };
static const VerinStr VERIN_TY_STR    = { 1, 6, VERIN_STR_ASCII | VERIN_STR_STATIC, 0u, "string" };
static const VerinStr VERIN_TY_LIST   = { 1, 4, VERIN_STR_ASCII | VERIN_STR_STATIC, 0u, "list" };
static const VerinStr VERIN_TY_REC    = { 1, 6, VERIN_STR_ASCII | VERIN_STR_STATIC, 0u, "record" };

VerinVal verin_type_of(VerinVal v) {
  if (verin_is_num(v)) return verin_tag_ptr(VERIN_TAG_STR, &VERIN_TY_NUM);
  if (verin_is_str(v)) return verin_tag_ptr(VERIN_TAG_STR, &VERIN_TY_STR);
  if (verin_is_rec_v(v) || verin_is_struct_v(v)) return verin_tag_ptr(VERIN_TAG_STR, &VERIN_TY_REC);
  if (verin_is_list_v(v) || verin_is_tbuf_v(v)) return verin_tag_ptr(VERIN_TAG_STR, &VERIN_TY_LIST);
  if (verin_is_bool(v)) return verin_tag_ptr(VERIN_TAG_STR, &VERIN_TY_BOOL);
  return verin_tag_ptr(VERIN_TAG_STR, &VERIN_TY_NULL);
}

static VerinStr verin_small_int_strs[256];
static char verin_small_int_chars[256][4];
typedef struct { char s[4]; uint8_t n; } VerinU8Comma;
static VerinU8Comma verin_u8_comma_lut[256];
static bool verin_small_int_inited = false;

static const char VERIN_DIGITS200[201] =
  "0001020304050607080910111213141516171819"
  "2021222324252627282930313233343536373839"
  "4041424344454647484950515253545556575859"
  "6061626364656667686970717273747576777879"
  "8081828384858687888990919293949596979899";

static inline char* verin_fmt_u32_to(char* out, uint32_t u) {
  if (u < 100u) {
    if (u < 10u) { *out++ = (char)('0' + u); return out; }
    memcpy(out, VERIN_DIGITS200 + u * 2u, 2);
    return out + 2;
  }
  char rev[12];
  char* p = rev + sizeof(rev);
  while (u >= 100u) {
    uint32_t q = u / 100u;
    uint32_t r = (u - q * 100u) * 2u;
    u = q;
    p -= 2;
    memcpy(p, VERIN_DIGITS200 + r, 2);
  }
  if (u >= 10u) {
    p -= 2;
    memcpy(p, VERIN_DIGITS200 + u * 2u, 2);
  } else {
    *--p = (char)('0' + u);
  }
  size_t n = (size_t)((rev + sizeof(rev)) - p);
  memcpy(out, p, n);
  return out + n;
}

static inline char* verin_fmt_i32_to(char* out, int32_t iv) {
  uint32_t u;
  if (iv < 0) {
    *out++ = '-';
    u = (uint32_t)(-(iv + 1)) + 1u;
  } else {
    u = (uint32_t)iv;
  }
  return verin_fmt_u32_to(out, u);
}

static inline char* verin_fmt_u64_to(char* out, uint64_t u) {
  if (__builtin_expect(u <= 0xffffffffULL, 1)) return verin_fmt_u32_to(out, (uint32_t)u);
  char rev[24];
  char* p = rev + sizeof(rev);
  while (u >= 100000000ULL) {
    uint64_t q = u / 100000000ULL;
    uint32_t r = (uint32_t)(u - q * 100000000ULL);
    u = q;
    uint32_t hi = r / 10000u;
    uint32_t lo = r - hi * 10000u;
    uint32_t hi1 = hi / 100u, hi2 = hi - hi1 * 100u;
    uint32_t lo1 = lo / 100u, lo2 = lo - lo1 * 100u;
    p -= 8;
    memcpy(p,     VERIN_DIGITS200 + hi1 * 2u, 2);
    memcpy(p + 2, VERIN_DIGITS200 + hi2 * 2u, 2);
    memcpy(p + 4, VERIN_DIGITS200 + lo1 * 2u, 2);
    memcpy(p + 6, VERIN_DIGITS200 + lo2 * 2u, 2);
  }
  uint32_t u32 = (uint32_t)u;
  while (u32 >= 100u) {
    uint32_t q = u32 / 100u;
    uint32_t r = (u32 - q * 100u) * 2u;
    u32 = q;
    p -= 2;
    memcpy(p, VERIN_DIGITS200 + r, 2);
  }
  if (u32 >= 10u) {
    p -= 2;
    memcpy(p, VERIN_DIGITS200 + u32 * 2u, 2);
  } else {
    *--p = (char)('0' + u32);
  }
  size_t n = (size_t)((rev + sizeof(rev)) - p);
  memcpy(out, p, n);
  return out + n;
}

static inline char* verin_fmt_i64_to(char* out, int64_t iv) {
  uint64_t u;
  if (iv < 0) {
    *out++ = '-';
    u = (uint64_t)(-(iv + 1)) + 1ULL;
  } else {
    u = (uint64_t)iv;
  }
  return verin_fmt_u64_to(out, u);
}

static void verin_init_small_ints(void) {
  if (__builtin_expect(verin_small_int_inited, 1)) return;
  for (uint32_t i = 0; i < 256u; i++) {
    char* b = verin_small_int_chars[i];
    uint32_t len = 0;
    if (i >= 100u) { b[len++] = (char)('0' + (i / 100u)); b[len++] = (char)('0' + ((i / 10u) % 10u)); b[len++] = (char)('0' + (i % 10u)); }
    else if (i >= 10u) { b[len++] = (char)('0' + (i / 10u)); b[len++] = (char)('0' + (i % 10u)); }
    else { b[len++] = (char)('0' + i); }
    b[len] = '\0';
    verin_small_int_strs[i].rc = 1;
    verin_small_int_strs[i].len = len;
    verin_small_int_strs[i].flags = VERIN_STR_ASCII | VERIN_STR_STATIC;
    verin_small_int_strs[i].hash = fnv1a_32(b, len);
    verin_small_int_strs[i].ptr = b;
    verin_u8_comma_lut[i].s[0] = ',';
    verin_u8_comma_lut[i].s[1] = b[0];
    verin_u8_comma_lut[i].s[2] = b[1];
    verin_u8_comma_lut[i].s[3] = b[2];
    verin_u8_comma_lut[i].n = (uint8_t)(len + 1u);
  }
  verin_small_int_inited = true;
}

static __attribute__((noinline, cold)) VerinStr* verin_val_to_sstr_slow(VerinRtHeader* h, VerinVal v) {
  if (verin_is_null(v)) return (VerinStr*)&VERIN_EMPTY_STR;
  if (v == VERIN_TRUE) return (VerinStr*)&VERIN_TRUE_STR;
  if (v == VERIN_FALSE) return (VerinStr*)&VERIN_FALSE_STR;
  if (verin_is_num(v)) {
    double d;
    memcpy(&d, &v, sizeof(d));
    char tmp[64];
    int n;
    if (isfinite(d) && floor(d) == d && fabs(d) < 9007199254740992.0) {
      /* Fast inline int64 -> ASCII with prehashed zero-alloc 0..255 cache + 2-digit LUT! */
      int64_t iv = (int64_t)d;
      if (__builtin_expect((uint64_t)iv < 256u, 1)) {
        if (__builtin_expect(!verin_small_int_inited, 0)) verin_init_small_ints();
        return &verin_small_int_strs[(uint32_t)iv];
      }
      char* end = verin_fmt_i64_to(tmp, iv);
      uint32_t len = (uint32_t)(end - tmp);
      uint8_t* mem = (uint8_t*)verin_arena_alloc(&h->arena, sizeof(VerinStr) + (size_t)len + 1u);
      VerinStr* s = (VerinStr*)mem;
      char* dst = (char*)(mem + sizeof(VerinStr));
      memcpy(dst, tmp, len);
      dst[len] = '\0';
      s->rc = 1;
      s->len = len;
      s->flags = VERIN_STR_ASCII | VERIN_STR_ARENA;
      s->hash = 0;
      s->ptr = dst;
      return s;
    } else {
      n = snprintf(tmp, sizeof(tmp), "%.15g", d);
      if (n < 0) n = 0;
    }
    return verin_str_copy_arena(h, tmp, (uint32_t)n);
  }
  return (VerinStr*)&VERIN_OBJ_STR;
}

static inline VerinStr* verin_val_to_sstr(VerinRtHeader* h, VerinVal v) {
  if (__builtin_expect(verin_is_str(v), 1)) return verin_as_str(v);
  return verin_val_to_sstr_slow(h, v);
}

VerinVal verin_to_str(VerinRtHeader* h, VerinVal v) {
  return verin_tag_ptr(VERIN_TAG_STR, verin_val_to_sstr(h, v));
}

double verin_to_int(VerinVal v) {
  double d = verin_unbox_f64(v);
  if (!isfinite(d)) return 0.0;
  return trunc(d);
}

static inline void verin_freeze_builder(VerinVal v) {
  if (verin_is_str(v)) {
    VerinStr* s = verin_as_str(v);
    if (__builtin_expect((s->flags & VERIN_STR_BUILDER) != 0, 0)) s->rc++;
  }
}

VerinVal verin_str_concat(VerinRtHeader* h, VerinVal a, VerinVal b) {
  VerinStr* sa = verin_val_to_sstr(h, a);
  VerinStr* sb = verin_val_to_sstr(h, b);
  if (sa->len == 0) return verin_tag_ptr(VERIN_TAG_STR, sb);
  if (sb->len == 0) return verin_tag_ptr(VERIN_TAG_STR, sa);
  uint32_t len = sa->len + sb->len;
  uint8_t* mem = (uint8_t*)verin_arena_alloc(&h->arena, sizeof(VerinStr) + (size_t)len + 1u);
  VerinStr* s = (VerinStr*)mem;
  char* buf = (char*)(mem + sizeof(VerinStr));
  memcpy(buf, sa->ptr, sa->len);
  memcpy(buf + sa->len, sb->ptr, sb->len);
  buf[len] = '\0';
  s->rc = 1;
  s->len = len;
  s->flags = (sa->flags & sb->flags & VERIN_STR_ASCII) | VERIN_STR_ARENA;
  s->hash = 0;
  s->ptr = buf;
  return verin_tag_ptr(VERIN_TAG_STR, s);
}

static __attribute__((noinline, cold)) VerinVal verin_str_append_local_slow(VerinRtHeader* h, VerinVal a, VerinVal b) {
  if (verin_is_num(a) && verin_is_num(b)) {
    return verin_box_f64(verin_unbox_f64(a) + verin_unbox_f64(b));
  }
  if (verin_is_list_v(a) && verin_is_list_v(b)) {
    VerinVal out = verin_list_new(h);
    verin_list_extend(h, out, a);
    verin_list_extend(h, out, b);
    return out;
  }
  VerinStr* sa = verin_val_to_sstr(h, a);
  VerinStr* sb = verin_val_to_sstr(h, b);
  if (sb->len == 0) return verin_tag_ptr(VERIN_TAG_STR, sa);
  if ((sa->flags & VERIN_STR_BUILDER) != 0 && sa->rc == 1) {
    VerinStrBuilder* bld = (VerinStrBuilder*)sa;
    uint32_t need = sa->len + sb->len + 1u;
    if (need > bld->cap) {
      uint32_t ncap = bld->cap * 2u;
      while (ncap < need) ncap *= 2u;
      char* nbuf = (char*)verin_arena_alloc(&h->arena, ncap);
      if (sa->len > 0) memcpy(nbuf, sa->ptr, sa->len);
      if (sb == sa) {
        memcpy(nbuf + sa->len, nbuf, sa->len);
      } else {
        memcpy(nbuf + sa->len, sb->ptr, sb->len);
      }
      sa->ptr = nbuf;
      bld->cap = ncap;
    } else {
      memcpy((char*)sa->ptr + sa->len, sb->ptr, sb->len);
    }
    sa->len += sb->len;
    ((char*)sa->ptr)[sa->len] = '\0';
    sa->hash = 0;
    if (!(sb->flags & VERIN_STR_ASCII)) sa->flags &= ~VERIN_STR_ASCII;
    return verin_tag_ptr(VERIN_TAG_STR, sa);
  }
  uint32_t len = sa->len + sb->len;
  uint32_t cap = 64u;
  while (cap < len + 16u) cap *= 2u;
  uint8_t* mem = (uint8_t*)verin_arena_alloc(&h->arena, sizeof(VerinStrBuilder) + (size_t)cap);
  VerinStrBuilder* bld = (VerinStrBuilder*)mem;
  char* buf = (char*)(mem + sizeof(VerinStrBuilder));
  if (sa->len > 0) memcpy(buf, sa->ptr, sa->len);
  memcpy(buf + sa->len, sb->ptr, sb->len);
  buf[len] = '\0';
  bld->base.rc = 1;
  bld->base.len = len;
  bld->base.flags = (sa->flags & sb->flags & VERIN_STR_ASCII) | VERIN_STR_ARENA | VERIN_STR_BUILDER;
  bld->base.hash = 0;
  bld->base.ptr = buf;
  bld->cap = cap;
  bld->_pad = 0;
  return verin_tag_ptr(VERIN_TAG_STR, &bld->base);
}

VerinVal verin_str_append_local(VerinRtHeader* h, VerinVal a, VerinVal b) {
  if (__builtin_expect(verin_is_str(a) && verin_is_str(b), 1)) {
    VerinStr* sa = verin_as_str(a);
    VerinStr* sb = verin_as_str(b);
    uint32_t blen = sb->len;
    if (__builtin_expect(blen == 0, 0)) return a;
    if (__builtin_expect((sa->flags & VERIN_STR_BUILDER) != 0 && sa->rc == 1 && sa != sb, 1)) {
      VerinStrBuilder* bld = (VerinStrBuilder*)sa;
      uint32_t alen = sa->len;
      uint32_t nlen = alen + blen;
      if (__builtin_expect(nlen < bld->cap, 1)) {
        char* dst = (char*)sa->ptr;
        memcpy(dst + alen, sb->ptr, blen);
        dst[nlen] = '\0';
        sa->len = nlen;
        sa->hash = 0;
        if (__builtin_expect(!(sb->flags & VERIN_STR_ASCII), 0)) sa->flags &= ~VERIN_STR_ASCII;
        return a;
      }
    }
  }
  return verin_str_append_local_slow(h, a, b);
}

static __attribute__((noinline, cold)) VerinVal verin_str_append_byte_slow(VerinRtHeader* h, VerinVal a, int32_t ch) {
  VerinStr* sa = verin_val_to_sstr(h, a);
  if ((sa->flags & VERIN_STR_BUILDER) != 0 && sa->rc == 1) {
    VerinStrBuilder* bld = (VerinStrBuilder*)sa;
    uint32_t need = sa->len + 2u;
    if (need > bld->cap) {
      uint32_t ncap = bld->cap * 2u;
      while (ncap < need) ncap *= 2u;
      char* nbuf = (char*)verin_arena_alloc(&h->arena, ncap);
      if (sa->len > 0) memcpy(nbuf, sa->ptr, sa->len);
      sa->ptr = nbuf;
      bld->cap = ncap;
    }
    char* p = (char*)sa->ptr;
    p[sa->len] = (char)(ch & 0xff);
    sa->len += 1u;
    p[sa->len] = '\0';
    sa->hash = 0;
    if (ch >= 0x80) sa->flags &= ~VERIN_STR_ASCII;
    return verin_tag_ptr(VERIN_TAG_STR, sa);
  }
  uint32_t len = sa->len + 1u;
  uint32_t cap = 64u;
  while (cap < len + 16u) cap *= 2u;
  uint8_t* mem = (uint8_t*)verin_arena_alloc(&h->arena, sizeof(VerinStrBuilder) + (size_t)cap);
  VerinStrBuilder* bld = (VerinStrBuilder*)mem;
  char* buf = (char*)(mem + sizeof(VerinStrBuilder));
  if (sa->len > 0) memcpy(buf, sa->ptr, sa->len);
  buf[sa->len] = (char)(ch & 0xff);
  buf[len] = '\0';
  bld->base.rc = 1;
  bld->base.len = len;
  bld->base.flags = ((ch < 0x80 ? (sa->flags & VERIN_STR_ASCII) : 0u)) | VERIN_STR_ARENA | VERIN_STR_BUILDER;
  bld->base.hash = 0;
  bld->base.ptr = buf;
  bld->cap = cap;
  bld->_pad = 0;
  return verin_tag_ptr(VERIN_TAG_STR, &bld->base);
}

VerinVal verin_str_append_byte(VerinRtHeader* h, VerinVal a, int32_t ch) {
  if (__builtin_expect((uint32_t)ch < 128u && verin_is_str(a), 1)) {
    VerinStr* sa = verin_as_str(a);
    if (__builtin_expect((sa->flags & VERIN_STR_BUILDER) != 0 && sa->rc == 1, 1)) {
      VerinStrBuilder* bld = (VerinStrBuilder*)sa;
      uint32_t len = sa->len;
      if (__builtin_expect(len + 1u < bld->cap, 1)) {
        char* p = (char*)sa->ptr;
        p[len] = (char)ch;
        p[len + 1u] = '\0';
        sa->len = len + 1u;
        sa->hash = 0;
        return a;
      }
    }
  }
  if (__builtin_expect(ch < 0, 0)) return a;
  return verin_str_append_byte_slow(h, a, ch);
}

VerinVal verin_str_append_bytes2(VerinRtHeader* h, VerinVal a, int32_t c0, int32_t c1) {
  if (__builtin_expect(((uint32_t)c0 | (uint32_t)c1) < 128u && verin_is_str(a), 1)) {
    VerinStr* sa = verin_as_str(a);
    if (__builtin_expect((sa->flags & VERIN_STR_BUILDER) != 0 && sa->rc == 1, 1)) {
      VerinStrBuilder* bld = (VerinStrBuilder*)sa;
      uint32_t len = sa->len;
      if (__builtin_expect(len + 2u < bld->cap, 1)) {
        char* p = (char*)sa->ptr;
        p[len] = (char)c0;
        p[len + 1u] = (char)c1;
        p[len + 2u] = '\0';
        sa->len = len + 2u;
        sa->hash = 0;
        return a;
      }
    }
  }
  a = verin_str_append_byte(h, a, c0);
  return verin_str_append_byte(h, a, c1);
}

VerinVal verin_str_append_bytes3(VerinRtHeader* h, VerinVal a, int32_t c0, int32_t c1, int32_t c2) {
  if (__builtin_expect(((uint32_t)c0 | (uint32_t)c1 | (uint32_t)c2) < 128u && verin_is_str(a), 1)) {
    VerinStr* sa = verin_as_str(a);
    if (__builtin_expect((sa->flags & VERIN_STR_BUILDER) != 0 && sa->rc == 1, 1)) {
      VerinStrBuilder* bld = (VerinStrBuilder*)sa;
      uint32_t len = sa->len;
      if (__builtin_expect(len + 3u < bld->cap, 1)) {
        char* p = (char*)sa->ptr;
        p[len] = (char)c0;
        p[len + 1u] = (char)c1;
        p[len + 2u] = (char)c2;
        p[len + 3u] = '\0';
        sa->len = len + 3u;
        sa->hash = 0;
        return a;
      }
    }
  }
  a = verin_str_append_byte(h, a, c0);
  a = verin_str_append_byte(h, a, c1);
  return verin_str_append_byte(h, a, c2);
}

static void clamp_slice(int32_t len, int32_t* start, int32_t* end);

VerinVal verin_str_append_slice(VerinRtHeader* h, VerinVal a, VerinVal src_v, int32_t start, int32_t end) {
  if (__builtin_expect(!verin_is_str(src_v), 0)) {
    return verin_str_append_local(h, a, verin_str_slice3(h, src_v, start, end));
  }
  VerinStr* sb = verin_as_str(src_v);
  clamp_slice((int32_t)sb->len, &start, &end);
  uint32_t slen = (uint32_t)(end - start);
  if (slen == 0) return a;
  VerinStr* sa = verin_val_to_sstr(h, a);
  if (__builtin_expect(sa == sb, 0)) {
    return verin_str_append_local(h, a, verin_str_slice3(h, src_v, start, end));
  }
  if (__builtin_expect((sa->flags & VERIN_STR_BUILDER) != 0 && sa->rc == 1, 1)) {
    VerinStrBuilder* bld = (VerinStrBuilder*)sa;
    uint32_t need = sa->len + slen + 1u;
    if (__builtin_expect(need > bld->cap, 0)) {
      uint32_t ncap = bld->cap * 2u;
      while (ncap < need) ncap *= 2u;
      char* nbuf = (char*)verin_arena_alloc(&h->arena, ncap);
      if (sa->len > 0) memcpy(nbuf, sa->ptr, sa->len);
      sa->ptr = nbuf;
      bld->cap = ncap;
    }
    memcpy((char*)sa->ptr + sa->len, sb->ptr + start, slen);
    sa->len += slen;
    ((char*)sa->ptr)[sa->len] = '\0';
    sa->hash = 0;
    if (!(sb->flags & VERIN_STR_ASCII)) sa->flags &= ~VERIN_STR_ASCII;
    return verin_tag_ptr(VERIN_TAG_STR, sa);
  }
  uint32_t len = sa->len + slen;
  uint32_t cap = 64u;
  while (cap < len + 16u) cap *= 2u;
  uint8_t* mem = (uint8_t*)verin_arena_alloc(&h->arena, sizeof(VerinStrBuilder) + (size_t)cap);
  VerinStrBuilder* bld = (VerinStrBuilder*)mem;
  char* buf = (char*)(mem + sizeof(VerinStrBuilder));
  if (sa->len > 0) memcpy(buf, sa->ptr, sa->len);
  memcpy(buf + sa->len, sb->ptr + start, slen);
  buf[len] = '\0';
  bld->base.rc = 1;
  bld->base.len = len;
  bld->base.flags = (sa->flags & sb->flags & VERIN_STR_ASCII) | VERIN_STR_ARENA | VERIN_STR_BUILDER;
  bld->base.hash = 0;
  bld->base.ptr = buf;
  bld->cap = cap;
  bld->_pad = 0;
  return verin_tag_ptr(VERIN_TAG_STR, &bld->base);
}

__attribute__((noinline, cold)) char* verin_sbuf_grow(
    VerinRtHeader* h, char* old_ptr, uint32_t len, uint32_t need, uint32_t* cap_out) {
  uint32_t ncap = *cap_out ? (*cap_out * 2u) : 64u;
  while (ncap < need) ncap *= 2u;
  char* nbuf = (char*)verin_arena_alloc(&h->arena, ncap);
  if (len > 0 && old_ptr) memcpy(nbuf, old_ptr, len);
  *cap_out = ncap;
  return nbuf;
}

uint64_t verin_sbuf_grow_pack(
    VerinRtHeader* h, char* old_ptr, uint32_t len, uint32_t need, uint32_t cur_cap) {
  uint32_t cap = cur_cap;
  char* np = verin_sbuf_grow(h, old_ptr, len, need, &cap);
  return ((uint64_t)cap << 32) | (uint64_t)(uintptr_t)np;
}

VerinVal verin_sbuf_finish(VerinRtHeader* h, char* ptr, uint32_t len, int32_t is_ascii) {
  if (__builtin_expect(len == 0 || !ptr, 0)) {
    return verin_str_lit(h, "", 0);
  }
  ptr[len] = '\0';
  VerinStr* s = (VerinStr*)verin_arena_alloc(&h->arena, sizeof(VerinStr));
  s->rc = 1;
  s->len = len;
  s->flags = (is_ascii ? VERIN_STR_ASCII : 0u) | VERIN_STR_ARENA;
  s->hash = 0;
  s->ptr = ptr;
  return verin_tag_ptr(VERIN_TAG_STR, s);
}

char* verin_sbuf_append_raw(
    VerinRtHeader* h, char* ptr, uint32_t* len_io, uint32_t* cap_io, const char* src, uint32_t slen) {
  if (__builtin_expect(slen == 0, 0)) return ptr;
  uint32_t len = *len_io;
  uint32_t need = len + slen + 1u;
  if (__builtin_expect(need > *cap_io, 0)) {
    ptr = verin_sbuf_grow(h, ptr, len, need, cap_io);
  }
  memcpy(ptr + len, src, slen);
  *len_io = len + slen;
  return ptr;
}

char* verin_sbuf_append_val(
    VerinRtHeader* h, char* ptr, uint32_t* len_io, uint32_t* cap_io, uint8_t* ascii_io, VerinVal v) {
  VerinStr* sb = verin_is_str(v) ? verin_as_str(v) : verin_val_to_sstr(h, v);
  uint32_t slen = sb->len;
  if (__builtin_expect(slen == 0, 0)) return ptr;
  uint32_t len = *len_io;
  uint32_t need = len + slen + 1u;
  if (__builtin_expect(need > *cap_io, 0)) {
    ptr = verin_sbuf_grow(h, ptr, len, need, cap_io);
  }
  memcpy(ptr + len, sb->ptr, slen);
  *len_io = len + slen;
  if (__builtin_expect(!(sb->flags & VERIN_STR_ASCII), 0)) *ascii_io = 0;
  return ptr;
}

char* verin_sbuf_append_slice(
    VerinRtHeader* h, char* ptr, uint32_t* len_io, uint32_t* cap_io, uint8_t* ascii_io,
    VerinVal src_v, int32_t start, int32_t end) {
  VerinStr* sb = verin_is_str(src_v) ? verin_as_str(src_v) : verin_val_to_sstr(h, src_v);
  clamp_slice((int32_t)sb->len, &start, &end);
  uint32_t slen = (uint32_t)(end - start);
  if (__builtin_expect(slen == 0, 0)) return ptr;
  uint32_t len = *len_io;
  uint32_t need = len + slen + 1u;
  if (__builtin_expect(need > *cap_io, 0)) {
    ptr = verin_sbuf_grow(h, ptr, len, need, cap_io);
  }
  memcpy(ptr + len, sb->ptr + start, slen);
  *len_io = len + slen;
  if (__builtin_expect(!(sb->flags & VERIN_STR_ASCII), 0)) *ascii_io = 0;
  return ptr;
}

__attribute__((noinline, cold)) VerinVal* verin_lbuf_grow(
    VerinRtHeader* h, VerinVal* old_ptr, uint32_t len, uint32_t need, uint32_t* cap_out) {
  uint32_t cap = *cap_out;
  uint32_t new_cap = cap ? cap : 8u;
  while (new_cap < need) new_cap = new_cap < 1024u ? (new_cap * 2u) : (new_cap + (new_cap >> 1));
  VerinVal* nb = (VerinVal*)verin_arena_alloc(&h->arena, (size_t)new_cap * sizeof(VerinVal));
  if (len > 0 && old_ptr) memcpy(nb, old_ptr, (size_t)len * sizeof(VerinVal));
  *cap_out = new_cap;
  return nb;
}

VerinVal verin_lbuf_finish(VerinRtHeader* h, VerinVal* ptr, uint32_t len, uint32_t cap) {
  VerinList* l = (VerinList*)verin_arena_alloc(&h->arena, sizeof(VerinList));
  l->rc = 1;
  l->len = len;
  l->cap = cap;
  l->flags = VERIN_STR_ARENA;
  l->items = ptr;
  return verin_tag_ptr(VERIN_TAG_LIST, l);
}

int32_t verin_str_index_of_byte(VerinRtHeader* h, VerinVal sv, int32_t ch, int32_t from) {
  VerinStr* s = verin_val_to_sstr(h, sv);
  if (from < 0) from = 0;
  uint32_t i = (uint32_t)from, n = s->len;
  if (i >= n) return -1;
#if defined(__wasm_simd128__)
  v128_t needle = wasm_i8x16_splat((int8_t)(ch & 0xff));
  while (i + 16u <= n) {
    uint32_t m = (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(wasm_v128_load(s->ptr + i), needle));
    if (m != 0u) return (int32_t)(i + (uint32_t)__builtin_ctz(m));
    i += 16u;
  }
  unsigned char c = (unsigned char)(ch & 0xff);
  for (; i < n; i++) {
    if ((unsigned char)s->ptr[i] == c) return (int32_t)i;
  }
  return -1;
#else
  const char* hit = (const char*)memchr(s->ptr + i, ch & 0xff, (size_t)(n - i));
  return hit ? (int32_t)(hit - s->ptr) : -1;
#endif
}

static inline int32_t verin_simd_memmem(const uint8_t* hay, uint32_t hlen, const uint8_t* ndl, uint32_t nlen, uint32_t from) {
  if (nlen == 0u) return from <= hlen ? (int32_t)from : (int32_t)hlen;
  if (from > hlen || nlen > hlen - from) return -1;
  uint8_t first = ndl[0];
  if (nlen == 1u) {
#if defined(__wasm_simd128__)
    uint32_t i = from;
    v128_t vf = wasm_i8x16_splat((int8_t)first);
    while (i + 16u <= hlen) {
      uint32_t m = (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(wasm_v128_load(hay + i), vf));
      if (m != 0u) return (int32_t)(i + (uint32_t)__builtin_ctz(m));
      i += 16u;
    }
    for (; i < hlen; i++) if (hay[i] == first) return (int32_t)i;
    return -1;
#else
    const uint8_t* hit = (const uint8_t*)memchr(hay + from, first, (size_t)(hlen - from));
    return hit ? (int32_t)(hit - hay) : -1;
#endif
  }
  uint32_t last_off = nlen - 1u;
  uint8_t last = ndl[last_off];
  uint32_t limit = hlen - nlen; /* inclusive max start index */
  uint32_t i = from;
#if defined(__AVX2__)
  if (limit >= i + 31u) {
    __m256i vf = _mm256_set1_epi8((char)first);
    __m256i vl = _mm256_set1_epi8((char)last);
    while (i + 31u <= limit) {
      __m256i b0 = _mm256_loadu_si256((const __m256i*)(hay + i));
      __m256i b1 = _mm256_loadu_si256((const __m256i*)(hay + i + last_off));
      uint32_t m = (uint32_t)_mm256_movemask_epi8(_mm256_and_si256(_mm256_cmpeq_epi8(b0, vf), _mm256_cmpeq_epi8(b1, vl)));
      while (m != 0u) {
        uint32_t bit = (uint32_t)__builtin_ctz(m);
        if (nlen == 2u || memcmp(hay + i + bit + 1u, ndl + 1u, nlen - 2u) == 0) {
          return (int32_t)(i + bit);
        }
        m &= m - 1u;
      }
      i += 32u;
    }
  }
#elif defined(__SSE2__)
  if (limit >= i + 15u) {
    __m128i vf = _mm_set1_epi8((char)first);
    __m128i vl = _mm_set1_epi8((char)last);
    while (i + 15u <= limit) {
      __m128i b0 = _mm_loadu_si128((const __m128i*)(hay + i));
      __m128i b1 = _mm_loadu_si128((const __m128i*)(hay + i + last_off));
      uint32_t m = (uint32_t)_mm_movemask_epi8(_mm_and_si128(_mm_cmpeq_epi8(b0, vf), _mm_cmpeq_epi8(b1, vl)));
      while (m != 0u) {
        uint32_t bit = (uint32_t)__builtin_ctz(m);
        if (nlen == 2u || memcmp(hay + i + bit + 1u, ndl + 1u, nlen - 2u) == 0) {
          return (int32_t)(i + bit);
        }
        m &= m - 1u;
      }
      i += 16u;
    }
  }
#elif defined(__wasm_simd128__)
  if (limit >= i + 15u) {
    v128_t vf = wasm_i8x16_splat((int8_t)first);
    v128_t vl = wasm_i8x16_splat((int8_t)last);
    while (i + 15u <= limit) {
      v128_t b0 = wasm_v128_load(hay + i);
      v128_t b1 = wasm_v128_load(hay + i + last_off);
      uint32_t m = (uint32_t)wasm_i8x16_bitmask(wasm_v128_and(wasm_i8x16_eq(b0, vf), wasm_i8x16_eq(b1, vl)));
      while (m != 0u) {
        uint32_t bit = (uint32_t)__builtin_ctz(m);
        if (nlen == 2u || memcmp(hay + i + bit + 1u, ndl + 1u, nlen - 2u) == 0) {
          return (int32_t)(i + bit);
        }
        m &= m - 1u;
      }
      i += 16u;
    }
  }
#endif
  while (i <= limit) {
    const uint8_t* hit = (const uint8_t*)memchr(hay + i, first, (size_t)(limit - i + 1u));
    if (!hit) return -1;
    i = (uint32_t)(hit - hay);
    if (hay[i + last_off] == last && (nlen == 2u || memcmp(hay + i + 1u, ndl + 1u, nlen - 2u) == 0)) {
      return (int32_t)i;
    }
    i++;
  }
  return -1;
}

int32_t verin_str_index_of(VerinRtHeader* h, VerinVal sv, VerinVal sub_v, int32_t from) {
  if (verin_is_tbuf_v(sv)) return verin_bytes_find(h, sv, (int32_t)verin_unbox_f64(sub_v), from);
  VerinStr* s = verin_val_to_sstr(h, sv);
  VerinStr* sub = verin_val_to_sstr(h, sub_v);
  if (from < 0) from = 0;
  return verin_simd_memmem((const uint8_t*)s->ptr, s->len, (const uint8_t*)sub->ptr, sub->len, (uint32_t)from);
}

static void clamp_slice(int32_t len, int32_t* start, int32_t* end) {
  int32_t s = *start < 0 ? len + *start : *start;
  int32_t e = *end < 0 ? len + *end : *end;
  if (s < 0) s = 0;
  if (s > len) s = len;
  if (e < 0) e = 0;
  if (e > len) e = len;
  if (e < s) e = s;
  *start = s;
  *end = e;
}

VerinVal verin_str_slice2(VerinRtHeader* h, VerinVal v, int32_t start) {
  if (verin_is_list_v(v)) return verin_list_slice(h, v, start);
  if (verin_is_tbuf_v(v)) return verin_tbuf_slice(h, v, start, (int32_t)verin_as_tbuf(v)->len);
  VerinStr* s = verin_val_to_sstr(h, v);
  int32_t end = (int32_t)s->len;
  clamp_slice((int32_t)s->len, &start, &end);
  if (__builtin_expect((s->flags & VERIN_STR_BUILDER) != 0, 0)) s->rc++;
  return verin_tag_ptr(VERIN_TAG_STR, verin_str_alloc_arena(h, s->ptr + start, (uint32_t)(end - start), s->flags & VERIN_STR_ASCII));
}

VerinVal verin_str_slice3(VerinRtHeader* h, VerinVal v, int32_t start, int32_t end) {
  if (verin_is_list_v(v)) {
    VerinList* l = verin_as_list(v);
    clamp_slice((int32_t)l->len, &start, &end);
    VerinVal out = verin_list_new(h);
    for (int32_t i = start; i < end; i++) verin_list_push(h, out, l->items[i]);
    return out;
  }
  if (verin_is_tbuf_v(v)) return verin_tbuf_slice(h, v, start, end);
  VerinStr* s = verin_val_to_sstr(h, v);
  clamp_slice((int32_t)s->len, &start, &end);
  uint32_t slen = (uint32_t)(end - start);
  if (slen == 0u) return verin_tag_ptr(VERIN_TAG_STR, (void*)&VERIN_EMPTY_STR);
  if (slen == 1u) {
    uint8_t b = (uint8_t)s->ptr[start];
    if (__builtin_expect(b < 128u, 1)) return verin_ascii_char_val(b);
  }
  if (__builtin_expect((s->flags & VERIN_STR_BUILDER) != 0, 0)) s->rc++;
  /* Zero-copy slice: 0 malloc, 0 memcpy! */
  return verin_tag_ptr(VERIN_TAG_STR, verin_str_alloc_arena(h, s->ptr + start, slen, s->flags & VERIN_STR_ASCII));
}

int32_t verin_str_starts_byte(VerinRtHeader* h, VerinVal sv, int32_t ch) {
  VerinStr* s = verin_val_to_sstr(h, sv);
  return (s->len > 0 && (uint8_t)s->ptr[0] == (uint8_t)ch) ? 1 : 0;
}

int32_t verin_str_starts(VerinRtHeader* h, VerinVal sv, VerinVal pref_v) {
  if (verin_is_tbuf_v(sv)) return verin_bytes_starts(h, sv, pref_v);
  VerinStr* s = verin_val_to_sstr(h, sv);
  VerinStr* p = verin_val_to_sstr(h, pref_v);
  if (p->len > s->len) return 0;
  return (p->len == 0 || memcmp(s->ptr, p->ptr, p->len) == 0) ? 1 : 0;
}

int32_t verin_str_ends_byte(VerinRtHeader* h, VerinVal sv, int32_t ch) {
  VerinStr* s = verin_val_to_sstr(h, sv);
  return (s->len > 0 && (uint8_t)s->ptr[s->len - 1u] == (uint8_t)ch) ? 1 : 0;
}

int32_t verin_str_ends(VerinRtHeader* h, VerinVal sv, VerinVal suf_v) {
  if (verin_is_tbuf_v(sv)) return verin_bytes_ends(h, sv, suf_v);
  VerinStr* s = verin_val_to_sstr(h, sv);
  VerinStr* sf = verin_val_to_sstr(h, suf_v);
  if (sf->len > s->len) return 0;
  return (sf->len == 0 || memcmp(s->ptr + (s->len - sf->len), sf->ptr, sf->len) == 0) ? 1 : 0;
}

int32_t verin_str_single_byte(VerinVal sv) {
  if (__builtin_expect(verin_is_str(sv), 1)) {
    VerinStr* s = verin_as_str(sv);
    if (__builtin_expect(s->len == 1, 1)) return (uint8_t)s->ptr[0];
  }
  return -1;
}

int32_t verin_str_char_code(VerinRtHeader* h, VerinVal sv, int32_t idx) {
  VerinStr* s = verin_val_to_sstr(h, sv);
  if (idx < 0 || (uint32_t)idx >= s->len) return -1;
  if (__builtin_expect((s->flags & VERIN_STR_ASCII) != 0, 1)) {
    return (uint8_t)s->ptr[idx];
  }
  /* Minimal UTF-8 decode for BMP code points (incl. UTF-8 BOM U+FEFF = 65279) */
  uint32_t pos = 0;
  int32_t cur = 0;
  while (pos < s->len) {
    uint8_t c = (uint8_t)s->ptr[pos];
    uint32_t cp = c;
    uint32_t step = 1;
    if ((c & 0xe0u) == 0xc0u && pos + 1 < s->len) {
      cp = ((uint32_t)(c & 0x1fu) << 6) | (uint8_t)(s->ptr[pos + 1] & 0x3fu);
      step = 2;
    } else if ((c & 0xf0u) == 0xe0u && pos + 2 < s->len) {
      cp = ((uint32_t)(c & 0x0fu) << 12) | ((uint32_t)(s->ptr[pos + 1] & 0x3fu) << 6) | (uint8_t)(s->ptr[pos + 2] & 0x3fu);
      step = 3;
    } else if ((c & 0xf8u) == 0xf0u && pos + 3 < s->len) {
      cp = ((uint32_t)(c & 0x07u) << 18) | ((uint32_t)(s->ptr[pos + 1] & 0x3fu) << 12) |
           ((uint32_t)(s->ptr[pos + 2] & 0x3fu) << 6) | (uint8_t)(s->ptr[pos + 3] & 0x3fu);
      step = 4;
    }
    if (cur == idx) return (int32_t)cp;
    pos += step;
    cur++;
  }
  return -1;
}

static inline bool is_ws(uint8_t c) {
  return c == ' ' || (uint8_t)(c - 9u) <= 4u;
}

static inline uint32_t verin_skip_ws_fwd(const char* p, uint32_t start, uint32_t end) {
  if (start >= end || !is_ws((uint8_t)p[start])) return start;
  start++;
#if defined(__AVX2__)
  if (end - start >= 32u) {
    const __m256i vsp = _mm256_set1_epi8(' ');
    const __m256i voff = _mm256_set1_epi8((char)(9 + 128));
    const __m256i vlim = _mm256_set1_epi8((char)(5 - 128));
    while (start + 32u <= end) {
      __m256i v = _mm256_loadu_si256((const __m256i*)(p + start));
      __m256i is_sp = _mm256_cmpeq_epi8(v, vsp);
      __m256i is_ctl = _mm256_cmpgt_epi8(vlim, _mm256_sub_epi8(v, voff));
      uint32_t m = (uint32_t)_mm256_movemask_epi8(_mm256_or_si256(is_sp, is_ctl));
      if (m != 0xffffffffu) return start + (uint32_t)__builtin_ctz(~m);
      start += 32u;
    }
  }
#elif defined(__SSE2__)
  if (end - start >= 16u) {
    const __m128i vsp = _mm_set1_epi8(' ');
    const __m128i voff = _mm_set1_epi8((char)(9 + 128));
    const __m128i vlim = _mm_set1_epi8((char)(5 - 128));
    while (start + 16u <= end) {
      __m128i v = _mm_loadu_si128((const __m128i*)(p + start));
      __m128i is_sp = _mm_cmpeq_epi8(v, vsp);
      __m128i is_ctl = _mm_cmpgt_epi8(vlim, _mm_sub_epi8(v, voff));
      uint32_t m = (uint32_t)_mm_movemask_epi8(_mm_or_si128(is_sp, is_ctl));
      if (m != 0xffffu) return start + (uint32_t)__builtin_ctz(~m);
      start += 16u;
    }
  }
#elif defined(__wasm_simd128__)
  if (end - start >= 16u) {
    const v128_t vsp = wasm_i8x16_splat(' ');
    const v128_t vnine = wasm_i8x16_splat(9);
    const v128_t vfour = wasm_i8x16_splat(4);
    while (start + 16u <= end) {
      v128_t v = wasm_v128_load(p + start);
      v128_t is_sp = wasm_i8x16_eq(v, vsp);
      v128_t is_ctl = wasm_u8x16_le(wasm_i8x16_sub(v, vnine), vfour);
      uint32_t m = (uint32_t)wasm_i8x16_bitmask(wasm_v128_or(is_sp, is_ctl));
      if (m != 0xffffu) return start + (uint32_t)__builtin_ctz(~m);
      start += 16u;
    }
  }
#endif
  while (start < end && is_ws((uint8_t)p[start])) start++;
  return start;
}

static inline uint32_t verin_skip_ws_bwd(const char* p, uint32_t start, uint32_t end) {
  if (end <= start || !is_ws((uint8_t)p[end - 1u])) return end;
  end--;
#if defined(__AVX2__)
  if (end - start >= 32u) {
    const __m256i vsp = _mm256_set1_epi8(' ');
    const __m256i voff = _mm256_set1_epi8((char)(9 + 128));
    const __m256i vlim = _mm256_set1_epi8((char)(5 - 128));
    while (end - start >= 32u) {
      __m256i v = _mm256_loadu_si256((const __m256i*)(p + (end - 32u)));
      __m256i is_sp = _mm256_cmpeq_epi8(v, vsp);
      __m256i is_ctl = _mm256_cmpgt_epi8(vlim, _mm256_sub_epi8(v, voff));
      uint32_t m = (uint32_t)_mm256_movemask_epi8(_mm256_or_si256(is_sp, is_ctl));
      if (m != 0xffffffffu) return (end - 32u) + (uint32_t)(32 - __builtin_clz(~m));
      end -= 32u;
    }
  }
#elif defined(__SSE2__)
  if (end - start >= 16u) {
    const __m128i vsp = _mm_set1_epi8(' ');
    const __m128i voff = _mm_set1_epi8((char)(9 + 128));
    const __m128i vlim = _mm_set1_epi8((char)(5 - 128));
    while (end - start >= 16u) {
      __m128i v = _mm_loadu_si128((const __m128i*)(p + (end - 16u)));
      __m128i is_sp = _mm_cmpeq_epi8(v, vsp);
      __m128i is_ctl = _mm_cmpgt_epi8(vlim, _mm_sub_epi8(v, voff));
      uint32_t m = (uint32_t)_mm_movemask_epi8(_mm_or_si128(is_sp, is_ctl));
      if (m != 0xffffu) return (end - 16u) + (uint32_t)(32 - __builtin_clz((~m) & 0xffffu));
      end -= 16u;
    }
  }
#elif defined(__wasm_simd128__)
  if (end - start >= 16u) {
    const v128_t vsp = wasm_i8x16_splat(' ');
    const v128_t vnine = wasm_i8x16_splat(9);
    const v128_t vfour = wasm_i8x16_splat(4);
    while (end - start >= 16u) {
      v128_t v = wasm_v128_load(p + (end - 16u));
      v128_t is_sp = wasm_i8x16_eq(v, vsp);
      v128_t is_ctl = wasm_u8x16_le(wasm_i8x16_sub(v, vnine), vfour);
      uint32_t m = (uint32_t)wasm_i8x16_bitmask(wasm_v128_or(is_sp, is_ctl));
      if (m != 0xffffu) return (end - 16u) + (uint32_t)(32 - __builtin_clz((~m) & 0xffffu));
      end -= 16u;
    }
  }
#endif
  while (end > start && is_ws((uint8_t)p[end - 1u])) end--;
  return end;
}

VerinVal verin_str_trim(VerinRtHeader* h, VerinVal sv) {
  VerinStr* s = verin_val_to_sstr(h, sv);
  uint32_t start = verin_skip_ws_fwd(s->ptr, 0, s->len);
  uint32_t end = verin_skip_ws_bwd(s->ptr, start, s->len);
  if (start == 0 && end == s->len) return verin_tag_ptr(VERIN_TAG_STR, s);
  if (__builtin_expect((s->flags & VERIN_STR_BUILDER) != 0, 0)) s->rc++;
  return verin_tag_ptr(VERIN_TAG_STR, verin_str_alloc_arena(h, s->ptr + start, end - start, s->flags & VERIN_STR_ASCII));
}

VerinVal verin_str_split(VerinRtHeader* h, VerinVal sv, VerinVal sep_v) {
  VerinStr* sep = verin_val_to_sstr(h, sep_v);
  if (__builtin_expect(sep->len == 1u, 1)) {
    return verin_str_split_byte(h, sv, (uint8_t)sep->ptr[0]);
  }
  if (sep->len == 0u) {
    return verin_str_chars(h, sv);
  }
  VerinStr* s = verin_val_to_sstr(h, sv);
  uint32_t n = s->len;
  uint32_t m = sep->len;
  uint32_t ascii_flag = (s->flags & VERIN_STR_ASCII) | VERIN_STR_ARENA;
  if (__builtin_expect((s->flags & VERIN_STR_BUILDER) != 0, 0)) s->rc++;
  if (n < m) {
    VerinVal out = verin_list_new(h);
    verin_list_push(h, out, verin_tag_ptr(VERIN_TAG_STR, s));
    return out;
  }
  /* Bet 155: Single-pass SIMD first+last-byte dual-mask hit collector + single-slab list/str allocation! */
  uint32_t last_start = n - m;
  unsigned char c0 = (unsigned char)sep->ptr[0];
  unsigned char cl = (unsigned char)sep->ptr[m - 1u];
  uint32_t stack_hits[256];
  uint32_t* hits = stack_hits;
  uint32_t cap = 256u;
  uint32_t count = 0u;
  uint32_t pos = 0u;
#define VERIN_SPLIT_PUSH_HIT(IDX) do { \
    if (count == cap) { \
      uint32_t ncap = cap * 2u; \
      uint32_t* nh = (uint32_t*)verin_arena_alloc(&h->arena, (size_t)ncap * sizeof(uint32_t)); \
      memcpy(nh, hits, (size_t)count * sizeof(uint32_t)); \
      hits = nh; cap = ncap; \
    } \
    hits[count++] = (IDX); \
  } while (0)
#if defined(__AVX2__)
  if (last_start >= 31u) {
    __m256i v0 = _mm256_set1_epi8((char)c0);
    __m256i vl = _mm256_set1_epi8((char)cl);
    while (pos + 31u <= last_start) {
      __m256i eq0 = _mm256_cmpeq_epi8(_mm256_loadu_si256((const __m256i*)(s->ptr + pos)), v0);
      __m256i eql = _mm256_cmpeq_epi8(_mm256_loadu_si256((const __m256i*)(s->ptr + pos + m - 1u)), vl);
      uint32_t mask = (uint32_t)_mm256_movemask_epi8(_mm256_and_si256(eq0, eql));
      if (!mask) { pos += 32u; continue; }
      uint32_t next_pos = pos + 32u;
      while (mask) {
        uint32_t tz = (uint32_t)__builtin_ctz(mask);
        uint32_t cand = pos + tz;
        if (m == 2u || memcmp(s->ptr + cand + 1u, sep->ptr + 1u, m - 2u) == 0) {
          VERIN_SPLIT_PUSH_HIT(cand);
          uint32_t after = cand + m;
          if (after >= next_pos) { next_pos = after; break; }
          mask &= (~0u << (after - pos));
          continue;
        }
        mask &= mask - 1u;
      }
      pos = next_pos;
    }
  }
#elif defined(__SSE2__)
  if (last_start >= 15u) {
    __m128i v0 = _mm_set1_epi8((char)c0);
    __m128i vl = _mm_set1_epi8((char)cl);
    while (pos + 15u <= last_start) {
      __m128i eq0 = _mm_cmpeq_epi8(_mm_loadu_si128((const __m128i*)(s->ptr + pos)), v0);
      __m128i eql = _mm_cmpeq_epi8(_mm_loadu_si128((const __m128i*)(s->ptr + pos + m - 1u)), vl);
      uint32_t mask = (uint32_t)_mm_movemask_epi8(_mm_and_si128(eq0, eql));
      if (!mask) { pos += 16u; continue; }
      uint32_t next_pos = pos + 16u;
      while (mask) {
        uint32_t tz = (uint32_t)__builtin_ctz(mask);
        uint32_t cand = pos + tz;
        if (m == 2u || memcmp(s->ptr + cand + 1u, sep->ptr + 1u, m - 2u) == 0) {
          VERIN_SPLIT_PUSH_HIT(cand);
          uint32_t after = cand + m;
          if (after >= next_pos) { next_pos = after; break; }
          mask &= (0xffffu << (after - pos)) & 0xffffu;
          continue;
        }
        mask &= mask - 1u;
      }
      pos = next_pos;
    }
  }
#elif defined(__wasm_simd128__)
  if (last_start >= 15u) {
    v128_t v0 = wasm_i8x16_splat((int8_t)c0);
    v128_t vl = wasm_i8x16_splat((int8_t)cl);
    while (pos + 15u <= last_start) {
      v128_t eq0 = wasm_i8x16_eq(wasm_v128_load(s->ptr + pos), v0);
      v128_t eql = wasm_i8x16_eq(wasm_v128_load(s->ptr + pos + m - 1u), vl);
      uint32_t mask = (uint32_t)wasm_i8x16_bitmask(wasm_v128_and(eq0, eql));
      if (!mask) { pos += 16u; continue; }
      uint32_t next_pos = pos + 16u;
      while (mask) {
        uint32_t tz = (uint32_t)__builtin_ctz(mask);
        uint32_t cand = pos + tz;
        if (m == 2u || memcmp(s->ptr + cand + 1u, sep->ptr + 1u, m - 2u) == 0) {
          VERIN_SPLIT_PUSH_HIT(cand);
          uint32_t after = cand + m;
          if (after >= next_pos) { next_pos = after; break; }
          mask &= (0xffffu << (after - pos)) & 0xffffu;
          continue;
        }
        mask &= mask - 1u;
      }
      pos = next_pos;
    }
  }
#endif
  while (pos <= last_start) {
    const char* f = (const char*)memchr(s->ptr + pos, c0, (size_t)(last_start - pos + 1u));
    if (!f) break;
    uint32_t cand = (uint32_t)(f - s->ptr);
    if ((unsigned char)s->ptr[cand + m - 1u] == cl && (m == 2u || memcmp(s->ptr + cand + 1u, sep->ptr + 1u, m - 2u) == 0)) {
      VERIN_SPLIT_PUSH_HIT(cand);
      pos = cand + m;
    } else {
      pos = cand + 1u;
    }
  }
#undef VERIN_SPLIT_PUSH_HIT
  if (count == 0u) {
    VerinVal out = verin_list_new(h);
    verin_list_push(h, out, verin_tag_ptr(VERIN_TAG_STR, s));
    return out;
  }
  uint32_t nseg = count + 1u;
  size_t list_sz = (sizeof(VerinList) + 7u) & ~7u;
  size_t items_sz = sizeof(VerinVal) * (size_t)nseg;
  size_t strs_sz = sizeof(VerinStr) * (size_t)nseg;
  uint8_t* mem = (uint8_t*)verin_arena_alloc(&h->arena, list_sz + items_sz + strs_sz);
  VerinList* l = (VerinList*)mem;
  VerinVal* items = (VerinVal*)(mem + list_sz);
  VerinStr* strs = (VerinStr*)(mem + list_sz + items_sz);
  l->rc = 1; l->len = nseg; l->cap = nseg; l->flags = VERIN_STR_ARENA; l->items = items;
  uint32_t seg_start = 0u;
  for (uint32_t i = 0u; i < count; i++) {
    uint32_t hpos = hits[i];
    strs[i].rc = 1;
    strs[i].len = hpos - seg_start;
    strs[i].flags = ascii_flag;
    strs[i].hash = 0;
    strs[i].ptr = s->ptr + seg_start;
    items[i] = verin_tag_ptr(VERIN_TAG_STR, &strs[i]);
    seg_start = hpos + m;
  }
  strs[count].rc = 1;
  strs[count].len = n - seg_start;
  strs[count].flags = ascii_flag;
  strs[count].hash = 0;
  strs[count].ptr = s->ptr + seg_start;
  items[count] = verin_tag_ptr(VERIN_TAG_STR, &strs[count]);
  return verin_tag_ptr(VERIN_TAG_LIST, l);
}

__attribute__((noinline)) VerinVal verin_str_split_byte(VerinRtHeader* h, VerinVal sv, int32_t ch_i) {
  VerinStr* s = verin_val_to_sstr(h, sv);
  uint32_t ascii_flag = (s->flags & VERIN_STR_ASCII) | VERIN_STR_ARENA;
  if (__builtin_expect((s->flags & VERIN_STR_BUILDER) != 0, 0)) s->rc++;
  unsigned char ch = (unsigned char)(ch_i & 0xff);
  const char* base = s->ptr;
  const char* end = base + s->len;
  const char* hit = (const char*)memchr(base, ch, s->len);
  if (!hit) {
    VerinVal out = verin_list_new(h);
    verin_list_push(h, out, verin_tag_ptr(VERIN_TAG_STR, s));
    return out;
  }
  const char* seg_p[64];
  uint32_t seg_l[64];
  uint32_t n = 0;
  const char* p = base;
  while (hit && n < 63u) {
    seg_p[n] = p;
    seg_l[n] = (uint32_t)(hit - p);
    n++;
    p = hit + 1;
    hit = (p < end) ? (const char*)memchr(p, ch, (size_t)(end - p)) : NULL;
  }
  if (__builtin_expect(!hit, 1)) {
    seg_p[n] = p;
    seg_l[n] = (uint32_t)(end - p);
    n++;
    size_t list_sz = (sizeof(VerinList) + 7u) & ~7u;
    size_t items_sz = sizeof(VerinVal) * (size_t)n;
    size_t strs_sz = sizeof(VerinStr) * (size_t)n;
    uint8_t* mem = (uint8_t*)verin_arena_alloc(&h->arena, list_sz + items_sz + strs_sz);
    VerinList* l = (VerinList*)mem;
    VerinVal* items = (VerinVal*)(mem + list_sz);
    VerinStr* strs = (VerinStr*)(mem + list_sz + items_sz);
    l->rc = 1;
    l->len = n;
    l->cap = n;
    l->flags = VERIN_STR_ARENA;
    l->items = items;
    for (uint32_t i = 0; i < n; i++) {
      strs[i].rc = 1;
      strs[i].len = seg_l[i];
      strs[i].flags = ascii_flag;
      strs[i].hash = 0;
      strs[i].ptr = seg_p[i];
      items[i] = verin_tag_ptr(VERIN_TAG_STR, &strs[i]);
    }
    return verin_tag_ptr(VERIN_TAG_LIST, l);
  }
  // >63 splits: count remaining delimiters with SIMD & allocate 1 single slab!
  uint32_t rem_start = (uint32_t)(p - base);
  uint32_t slen = s->len;
  uint32_t rem_delims = 0;
  uint32_t ci = rem_start;
#if defined(__AVX2__)
  if (slen - ci >= 32u) {
    __m256i vc = _mm256_set1_epi8((char)ch);
    for (; ci + 32u <= slen; ci += 32u) {
      uint32_t m = (uint32_t)_mm256_movemask_epi8(_mm256_cmpeq_epi8(_mm256_loadu_si256((const __m256i*)(base + ci)), vc));
      rem_delims += (uint32_t)__builtin_popcount(m);
    }
  }
#elif defined(__SSE2__)
  if (slen - ci >= 16u) {
    __m128i vc = _mm_set1_epi8((char)ch);
    for (; ci + 16u <= slen; ci += 16u) {
      uint32_t m = (uint32_t)_mm_movemask_epi8(_mm_cmpeq_epi8(_mm_loadu_si128((const __m128i*)(base + ci)), vc));
      rem_delims += (uint32_t)__builtin_popcount(m);
    }
  }
#elif defined(__wasm_simd128__)
  if (slen - ci >= 16u) {
    v128_t vc = wasm_i8x16_splat((int8_t)ch);
    for (; ci + 16u <= slen; ci += 16u) {
      uint32_t m = (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(wasm_v128_load(base + ci), vc));
      rem_delims += (uint32_t)__builtin_popcount(m);
    }
  }
#endif
  for (; ci < slen; ci++) rem_delims += ((unsigned char)base[ci] == ch);
  uint32_t total = n + rem_delims + 1u;
  size_t list_sz = (sizeof(VerinList) + 7u) & ~7u;
  size_t items_sz = sizeof(VerinVal) * (size_t)total;
  size_t strs_sz = sizeof(VerinStr) * (size_t)total;
  uint8_t* mem = (uint8_t*)verin_arena_alloc(&h->arena, list_sz + items_sz + strs_sz);
  VerinList* l = (VerinList*)mem;
  VerinVal* items = (VerinVal*)(mem + list_sz);
  VerinStr* strs = (VerinStr*)(mem + list_sz + items_sz);
  l->rc = 1; l->len = total; l->cap = total; l->flags = VERIN_STR_ARENA; l->items = items;
  for (uint32_t i = 0; i < n; i++) {
    strs[i].rc = 1; strs[i].len = seg_l[i]; strs[i].flags = ascii_flag; strs[i].hash = 0; strs[i].ptr = seg_p[i];
    items[i] = verin_tag_ptr(VERIN_TAG_STR, &strs[i]);
  }
  uint32_t li = n, seg_start = rem_start, pos = rem_start;
#if defined(__AVX2__)
  if (slen - pos >= 32u) {
    __m256i vc = _mm256_set1_epi8((char)ch);
    for (; pos + 32u <= slen; pos += 32u) {
      uint32_t m = (uint32_t)_mm256_movemask_epi8(_mm256_cmpeq_epi8(_mm256_loadu_si256((const __m256i*)(base + pos)), vc));
      while (m) {
        uint32_t idx = pos + (uint32_t)__builtin_ctz(m);
        strs[li].rc = 1; strs[li].len = idx - seg_start; strs[li].flags = ascii_flag; strs[li].hash = 0; strs[li].ptr = base + seg_start;
        items[li] = verin_tag_ptr(VERIN_TAG_STR, &strs[li]);
        li++; seg_start = idx + 1u;
        m &= m - 1u;
      }
    }
  }
#elif defined(__SSE2__)
  if (slen - pos >= 16u) {
    __m128i vc = _mm_set1_epi8((char)ch);
    for (; pos + 16u <= slen; pos += 16u) {
      uint32_t m = (uint32_t)_mm_movemask_epi8(_mm_cmpeq_epi8(_mm_loadu_si128((const __m128i*)(base + pos)), vc));
      while (m) {
        uint32_t idx = pos + (uint32_t)__builtin_ctz(m);
        strs[li].rc = 1; strs[li].len = idx - seg_start; strs[li].flags = ascii_flag; strs[li].hash = 0; strs[li].ptr = base + seg_start;
        items[li] = verin_tag_ptr(VERIN_TAG_STR, &strs[li]);
        li++; seg_start = idx + 1u;
        m &= m - 1u;
      }
    }
  }
#elif defined(__wasm_simd128__)
  if (slen - pos >= 16u) {
    v128_t vc = wasm_i8x16_splat((int8_t)ch);
    for (; pos + 16u <= slen; pos += 16u) {
      uint32_t m = (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(wasm_v128_load(base + pos), vc));
      while (m) {
        uint32_t idx = pos + (uint32_t)__builtin_ctz(m);
        strs[li].rc = 1; strs[li].len = idx - seg_start; strs[li].flags = ascii_flag; strs[li].hash = 0; strs[li].ptr = base + seg_start;
        items[li] = verin_tag_ptr(VERIN_TAG_STR, &strs[li]);
        li++; seg_start = idx + 1u;
        m &= m - 1u;
      }
    }
  }
#endif
  for (; pos < slen; pos++) {
    if ((unsigned char)base[pos] == ch) {
      strs[li].rc = 1; strs[li].len = pos - seg_start; strs[li].flags = ascii_flag; strs[li].hash = 0; strs[li].ptr = base + seg_start;
      items[li] = verin_tag_ptr(VERIN_TAG_STR, &strs[li]);
      li++; seg_start = pos + 1u;
    }
  }
  strs[li].rc = 1; strs[li].len = slen - seg_start; strs[li].flags = ascii_flag; strs[li].hash = 0; strs[li].ptr = base + seg_start;
  items[li] = verin_tag_ptr(VERIN_TAG_STR, &strs[li]);
  li++;
  l->len = li;
  return verin_tag_ptr(VERIN_TAG_LIST, l);
}

int32_t verin_str_split_byte_len(VerinRtHeader* h, VerinVal sv, int32_t ch_i) {
  VerinStr* s = verin_val_to_sstr(h, sv);
  unsigned char ch = (unsigned char)(ch_i & 0xff);
  const char* p = s->ptr;
  uint32_t n = s->len;
  uint32_t i = 0;
  int32_t count = 1;
#if defined(__wasm_simd128__)
  if (n >= 16u) {
    v128_t vc = wasm_i8x16_splat((int8_t)ch);
    for (; i + 16u <= n; i += 16u) {
      uint32_t m = (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(wasm_v128_load(p + i), vc));
      count += __builtin_popcount(m);
    }
  }
#elif defined(__AVX2__)
  if (n >= 32u) {
    __m256i vc = _mm256_set1_epi8((char)ch);
    for (; i + 32u <= n; i += 32u) {
      uint32_t m = (uint32_t)_mm256_movemask_epi8(_mm256_cmpeq_epi8(_mm256_loadu_si256((const __m256i*)(p + i)), vc));
      count += __builtin_popcount(m);
    }
  }
#elif defined(__SSE2__)
  if (n >= 16u) {
    __m128i vc = _mm_set1_epi8((char)ch);
    for (; i + 16u <= n; i += 16u) {
      uint32_t m = (uint32_t)_mm_movemask_epi8(_mm_cmpeq_epi8(_mm_loadu_si128((const __m128i*)(p + i)), vc));
      count += __builtin_popcount(m);
    }
  }
#endif
  for (; i < n; i++) {
    count += ((unsigned char)p[i] == ch);
  }
  return count;
}

VerinVal verin_str_lower(VerinRtHeader* h, VerinVal sv) {
  VerinStr* s = verin_val_to_sstr(h, sv);
  uint32_t n = s->len;
  const char* p = s->ptr;
  if (n == 1u) {
    uint8_t b = (uint8_t)p[0];
    if ((unsigned)(b - 'A') < 26u) return verin_ascii_char_val((uint8_t)(b + 32u));
    return sv;
  }
  uint32_t first = n;
  uint32_t i = 0;
#if defined(__wasm_simd128__)
  v128_t vA = wasm_i8x16_splat('A');
  v128_t v26 = wasm_i8x16_splat(26);
  v128_t v20 = wasm_i8x16_splat(0x20);
  for (; i + 16 <= n; i += 16) {
    v128_t ch = wasm_v128_load(p + i);
    int32_t mask = wasm_i8x16_bitmask(wasm_u8x16_lt(wasm_i8x16_sub(ch, vA), v26));
    if (mask != 0) { first = i + (uint32_t)__builtin_ctz((unsigned)mask); break; }
  }
#elif defined(__AVX2__)
  __m256i vAm1_32 = _mm256_set1_epi8('A' - 1);
  __m256i vZp1_32 = _mm256_set1_epi8('Z' + 1);
  __m256i v20_32 = _mm256_set1_epi8(0x20);
  for (; i + 32u <= n; i += 32u) {
    __m256i ch = _mm256_loadu_si256((const __m256i*)(p + i));
    uint32_t mask = (uint32_t)_mm256_movemask_epi8(_mm256_and_si256(_mm256_cmpgt_epi8(ch, vAm1_32), _mm256_cmpgt_epi8(vZp1_32, ch)));
    if (mask != 0u) { first = i + (uint32_t)__builtin_ctz(mask); break; }
  }
#elif defined(__SSE2__)
  __m128i vAm1_16 = _mm_set1_epi8('A' - 1);
  __m128i vZp1_16 = _mm_set1_epi8('Z' + 1);
  __m128i v20_16 = _mm_set1_epi8(0x20);
  for (; i + 16u <= n; i += 16u) {
    __m128i ch = _mm_loadu_si128((const __m128i*)(p + i));
    uint32_t mask = (uint32_t)_mm_movemask_epi8(_mm_and_si128(_mm_cmpgt_epi8(ch, vAm1_16), _mm_cmpgt_epi8(vZp1_16, ch)));
    if (mask != 0u) { first = i + (uint32_t)__builtin_ctz(mask); break; }
  }
#endif
  if (first == n) {
    for (; i < n; i++) {
      if ((unsigned)((uint8_t)p[i] - 'A') < 26u) { first = i; break; }
    }
  }
  if (first == n) return verin_tag_ptr(VERIN_TAG_STR, s);
  char* buf = (char*)verin_arena_alloc(&h->arena, (size_t)n + 1u);
  if (first > 0) memcpy(buf, p, first);
  uint32_t j = first;
#if defined(__wasm_simd128__)
  for (; j + 16 <= n; j += 16) {
    v128_t ch = wasm_v128_load(p + j);
    v128_t is_up = wasm_u8x16_lt(wasm_i8x16_sub(ch, vA), v26);
    wasm_v128_store(buf + j, wasm_v128_or(ch, wasm_v128_and(is_up, v20)));
  }
#elif defined(__AVX2__)
  for (; j + 32u <= n; j += 32u) {
    __m256i ch = _mm256_loadu_si256((const __m256i*)(p + j));
    __m256i is_up = _mm256_and_si256(_mm256_cmpgt_epi8(ch, vAm1_32), _mm256_cmpgt_epi8(vZp1_32, ch));
    _mm256_storeu_si256((__m256i*)(buf + j), _mm256_or_si256(ch, _mm256_and_si256(is_up, v20_32)));
  }
#elif defined(__SSE2__)
  for (; j + 16u <= n; j += 16u) {
    __m128i ch = _mm_loadu_si128((const __m128i*)(p + j));
    __m128i is_up = _mm_and_si128(_mm_cmpgt_epi8(ch, vAm1_16), _mm_cmpgt_epi8(vZp1_16, ch));
    _mm_storeu_si128((__m128i*)(buf + j), _mm_or_si128(ch, _mm_and_si128(is_up, v20_16)));
  }
#endif
  for (; j < n; j++) {
    uint8_t c = (uint8_t)p[j];
    buf[j] = ((unsigned)(c - 'A') < 26u) ? (char)(c | 0x20u) : (char)c;
  }
  buf[n] = '\0';
  return verin_tag_ptr(VERIN_TAG_STR, verin_str_alloc_arena(h, buf, n, s->flags & VERIN_STR_ASCII));
}

VerinVal verin_str_upper(VerinRtHeader* h, VerinVal sv) {
  VerinStr* s = verin_val_to_sstr(h, sv);
  uint32_t n = s->len;
  const char* p = s->ptr;
  if (n == 1u) {
    uint8_t b = (uint8_t)p[0];
    if ((unsigned)(b - 'a') < 26u) return verin_ascii_char_val((uint8_t)(b - 32u));
    return sv;
  }
  uint32_t first = n;
  uint32_t i = 0;
#if defined(__wasm_simd128__)
  v128_t va = wasm_i8x16_splat('a');
  v128_t v26 = wasm_i8x16_splat(26);
  v128_t v20 = wasm_i8x16_splat(0x20);
  for (; i + 16 <= n; i += 16) {
    v128_t ch = wasm_v128_load(p + i);
    int32_t mask = wasm_i8x16_bitmask(wasm_u8x16_lt(wasm_i8x16_sub(ch, va), v26));
    if (mask != 0) { first = i + (uint32_t)__builtin_ctz((unsigned)mask); break; }
  }
#elif defined(__AVX2__)
  __m256i vam1_32 = _mm256_set1_epi8('a' - 1);
  __m256i vzp1_32 = _mm256_set1_epi8('z' + 1);
  __m256i v20_32 = _mm256_set1_epi8(0x20);
  for (; i + 32u <= n; i += 32u) {
    __m256i ch = _mm256_loadu_si256((const __m256i*)(p + i));
    uint32_t mask = (uint32_t)_mm256_movemask_epi8(_mm256_and_si256(_mm256_cmpgt_epi8(ch, vam1_32), _mm256_cmpgt_epi8(vzp1_32, ch)));
    if (mask != 0u) { first = i + (uint32_t)__builtin_ctz(mask); break; }
  }
#elif defined(__SSE2__)
  __m128i vam1_16 = _mm_set1_epi8('a' - 1);
  __m128i vzp1_16 = _mm_set1_epi8('z' + 1);
  __m128i v20_16 = _mm_set1_epi8(0x20);
  for (; i + 16u <= n; i += 16u) {
    __m128i ch = _mm_loadu_si128((const __m128i*)(p + i));
    uint32_t mask = (uint32_t)_mm_movemask_epi8(_mm_and_si128(_mm_cmpgt_epi8(ch, vam1_16), _mm_cmpgt_epi8(vzp1_16, ch)));
    if (mask != 0u) { first = i + (uint32_t)__builtin_ctz(mask); break; }
  }
#endif
  if (first == n) {
    for (; i < n; i++) {
      if ((unsigned)((uint8_t)p[i] - 'a') < 26u) { first = i; break; }
    }
  }
  if (first == n) return verin_tag_ptr(VERIN_TAG_STR, s);
  char* buf = (char*)verin_arena_alloc(&h->arena, (size_t)n + 1u);
  if (first > 0) memcpy(buf, p, first);
  uint32_t j = first;
#if defined(__wasm_simd128__)
  for (; j + 16 <= n; j += 16) {
    v128_t ch = wasm_v128_load(p + j);
    v128_t is_lo = wasm_u8x16_lt(wasm_i8x16_sub(ch, va), v26);
    wasm_v128_store(buf + j, wasm_v128_xor(ch, wasm_v128_and(is_lo, v20)));
  }
#elif defined(__AVX2__)
  for (; j + 32u <= n; j += 32u) {
    __m256i ch = _mm256_loadu_si256((const __m256i*)(p + j));
    __m256i is_lo = _mm256_and_si256(_mm256_cmpgt_epi8(ch, vam1_32), _mm256_cmpgt_epi8(vzp1_32, ch));
    _mm256_storeu_si256((__m256i*)(buf + j), _mm256_xor_si256(ch, _mm256_and_si256(is_lo, v20_32)));
  }
#elif defined(__SSE2__)
  for (; j + 16u <= n; j += 16u) {
    __m128i ch = _mm_loadu_si128((const __m128i*)(p + j));
    __m128i is_lo = _mm_and_si128(_mm_cmpgt_epi8(ch, vam1_16), _mm_cmpgt_epi8(vzp1_16, ch));
    _mm_storeu_si128((__m128i*)(buf + j), _mm_xor_si128(ch, _mm_and_si128(is_lo, v20_16)));
  }
#endif
  for (; j < n; j++) {
    uint8_t c = (uint8_t)p[j];
    buf[j] = ((unsigned)(c - 'a') < 26u) ? (char)(c - 32u) : (char)c;
  }
  buf[n] = '\0';
  return verin_tag_ptr(VERIN_TAG_STR, verin_str_alloc_arena(h, buf, n, s->flags & VERIN_STR_ASCII));
}

VerinVal verin_str_replace(VerinRtHeader* h, VerinVal sv, VerinVal from_v, VerinVal to_v) {
  VerinStr* s = verin_val_to_sstr(h, sv);
  VerinStr* from = verin_val_to_sstr(h, from_v);
  VerinStr* to = verin_val_to_sstr(h, to_v);
  if (from->len == 0 || s->len < from->len) return verin_tag_ptr(VERIN_TAG_STR, s);

  /* Fast SIMD path for 1-byte needles (zero-copy when not found!) */
  if (from->len == 1) {
    unsigned char ch = (unsigned char)from->ptr[0];
    const char* first = (const char*)memchr(s->ptr, ch, s->len);
    if (!first) return verin_tag_ptr(VERIN_TAG_STR, s);
    if (to->len == 1) {
      /* Single-pass SIMD 1B -> 1B replacement (32B/cycle AVX2, 16B/cycle SSE2/WASM!) */
      unsigned char rep = (unsigned char)to->ptr[0];
      if (rep == ch) return verin_tag_ptr(VERIN_TAG_STR, s);
      uint32_t n = s->len;
      char* buf = (char*)verin_arena_alloc(&h->arena, (size_t)n + 1u);
      uint32_t i = (uint32_t)(first - s->ptr);
      if (i > 0u) memcpy(buf, s->ptr, i);
#if defined(__wasm_simd128__)
      v128_t vfrom = wasm_i8x16_splat((int8_t)ch);
      v128_t vto = wasm_i8x16_splat((int8_t)rep);
      for (; i + 16u <= n; i += 16u) {
        v128_t v = wasm_v128_load(s->ptr + i);
        v128_t eq = wasm_i8x16_eq(v, vfrom);
        wasm_v128_store(buf + i, wasm_v128_bitselect(vto, v, eq));
      }
#elif defined(__AVX2__)
      __m256i vfrom = _mm256_set1_epi8((char)ch);
      __m256i vto = _mm256_set1_epi8((char)rep);
      for (; i + 32u <= n; i += 32u) {
        __m256i v = _mm256_loadu_si256((const __m256i*)(s->ptr + i));
        __m256i eq = _mm256_cmpeq_epi8(v, vfrom);
        _mm256_storeu_si256((__m256i*)(buf + i), _mm256_blendv_epi8(v, vto, eq));
      }
#elif defined(__SSE2__)
      __m128i vfrom = _mm_set1_epi8((char)ch);
      __m128i vto = _mm_set1_epi8((char)rep);
      for (; i + 16u <= n; i += 16u) {
        __m128i v = _mm_loadu_si128((const __m128i*)(s->ptr + i));
        __m128i eq = _mm_cmpeq_epi8(v, vfrom);
        _mm_storeu_si128((__m128i*)(buf + i), _mm_or_si128(_mm_and_si128(eq, vto), _mm_andnot_si128(eq, v)));
      }
#endif
      for (; i < n; i++) {
        unsigned char c = (unsigned char)s->ptr[i];
        buf[i] = (c == ch) ? (char)rep : (char)c;
      }
      buf[n] = '\0';
      uint32_t flags = (s->flags & to->flags & VERIN_STR_ASCII);
      return verin_tag_ptr(VERIN_TAG_STR, verin_str_alloc_arena(h, buf, n, flags));
    }
    /* Single-pass SIMD 1B -> NB hit collector (AVX2/SSE2/WASM SIMD128) */
    uint32_t stack_hits[256];
    uint32_t* hits = stack_hits;
    uint32_t cap = 256u;
    uint32_t count = 1u;
    hits[0] = (uint32_t)(first - s->ptr);
    uint32_t pos = hits[0] + 1u;
    uint32_t n = s->len;
#define VERIN_PUSH_HIT(IDX) do { \
      if (count == cap) { \
        uint32_t ncap = cap * 2u; \
        uint32_t* nh = (uint32_t*)verin_arena_alloc(&h->arena, (size_t)ncap * sizeof(uint32_t)); \
        memcpy(nh, hits, (size_t)count * sizeof(uint32_t)); \
        hits = nh; cap = ncap; \
      } \
      hits[count++] = (IDX); \
    } while (0)
#if defined(__AVX2__)
    __m256i vch = _mm256_set1_epi8((char)ch);
    while (pos + 32u <= n) {
      uint32_t mask = (uint32_t)_mm256_movemask_epi8(_mm256_cmpeq_epi8(_mm256_loadu_si256((const __m256i*)(s->ptr + pos)), vch));
      while (mask) {
        uint32_t tz = (uint32_t)__builtin_ctz(mask);
        VERIN_PUSH_HIT(pos + tz);
        mask &= mask - 1u;
      }
      pos += 32u;
    }
#endif
#if defined(__SSE2__)
    __m128i vch16 = _mm_set1_epi8((char)ch);
    while (pos + 16u <= n) {
      uint32_t mask = (uint32_t)_mm_movemask_epi8(_mm_cmpeq_epi8(_mm_loadu_si128((const __m128i*)(s->ptr + pos)), vch16));
      while (mask) {
        uint32_t tz = (uint32_t)__builtin_ctz(mask);
        VERIN_PUSH_HIT(pos + tz);
        mask &= mask - 1u;
      }
      pos += 16u;
    }
#elif defined(__wasm_simd128__)
    v128_t vch16 = wasm_i8x16_splat((int8_t)ch);
    while (pos + 16u <= n) {
      uint32_t mask = (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(wasm_v128_load(s->ptr + pos), vch16));
      while (mask) {
        uint32_t tz = (uint32_t)__builtin_ctz(mask);
        VERIN_PUSH_HIT(pos + tz);
        mask &= mask - 1u;
      }
      pos += 16u;
    }
#endif
    for (; pos < n; pos++) {
      if ((unsigned char)s->ptr[pos] == ch) VERIN_PUSH_HIT(pos);
    }
    uint32_t out_len = n - count + count * to->len;
    char* buf = (char*)verin_arena_alloc(&h->arena, (size_t)out_len + 1u);
    char* dst = buf;
    uint32_t cur = 0;
    for (uint32_t k = 0; k < count; k++) {
      uint32_t hpos = hits[k];
      uint32_t chunk = hpos - cur;
      if (chunk > 0u) { memcpy(dst, s->ptr + cur, chunk); dst += chunk; }
      if (to->len > 0u) { memcpy(dst, to->ptr, to->len); dst += to->len; }
      cur = hpos + 1u;
    }
    uint32_t rem = n - cur;
    if (rem > 0u) { memcpy(dst, s->ptr + cur, rem); dst += rem; }
    *dst = '\0';
    uint32_t flags = (s->flags & to->flags & VERIN_STR_ASCII);
    return verin_tag_ptr(VERIN_TAG_STR, verin_str_alloc_arena(h, buf, out_len, flags));
  }

  /* Multi-byte needle: single-pass SIMD first+last-byte hit collector! */
  uint32_t n = s->len;
  uint32_t m = from->len;
  uint32_t last_start = n - m;
  unsigned char c0 = (unsigned char)from->ptr[0];
  unsigned char cl = (unsigned char)from->ptr[m - 1u];
  uint32_t stack_hits[256];
  uint32_t* hits = stack_hits;
  uint32_t cap = 256u;
  uint32_t count = 0u;
  uint32_t pos = 0u;
#if defined(__AVX2__)
  if (last_start >= 31u) {
    __m256i v0 = _mm256_set1_epi8((char)c0);
    __m256i vl = _mm256_set1_epi8((char)cl);
    while (pos + 31u <= last_start) {
      __m256i eq0 = _mm256_cmpeq_epi8(_mm256_loadu_si256((const __m256i*)(s->ptr + pos)), v0);
      __m256i eql = _mm256_cmpeq_epi8(_mm256_loadu_si256((const __m256i*)(s->ptr + pos + m - 1u)), vl);
      uint32_t mask = (uint32_t)_mm256_movemask_epi8(_mm256_and_si256(eq0, eql));
      if (!mask) { pos += 32u; continue; }
      uint32_t next_pos = pos + 32u;
      while (mask) {
        uint32_t tz = (uint32_t)__builtin_ctz(mask);
        uint32_t cand = pos + tz;
        if (m == 2u || memcmp(s->ptr + cand + 1u, from->ptr + 1u, m - 2u) == 0) {
          VERIN_PUSH_HIT(cand);
          uint32_t after = cand + m;
          if (after >= next_pos) { next_pos = after; break; }
          /* Clear overlapping candidate bits in this 32B block */
          uint32_t skip_bits = after - pos;
          mask &= (~0u << skip_bits);
          continue;
        }
        mask &= mask - 1u;
      }
      pos = next_pos;
    }
  }
#endif
#if defined(__SSE2__)
  if (last_start >= 15u) {
    __m128i v0 = _mm_set1_epi8((char)c0);
    __m128i vl = _mm_set1_epi8((char)cl);
    while (pos + 15u <= last_start) {
      __m128i eq0 = _mm_cmpeq_epi8(_mm_loadu_si128((const __m128i*)(s->ptr + pos)), v0);
      __m128i eql = _mm_cmpeq_epi8(_mm_loadu_si128((const __m128i*)(s->ptr + pos + m - 1u)), vl);
      uint32_t mask = (uint32_t)_mm_movemask_epi8(_mm_and_si128(eq0, eql));
      if (!mask) { pos += 16u; continue; }
      uint32_t next_pos = pos + 16u;
      while (mask) {
        uint32_t tz = (uint32_t)__builtin_ctz(mask);
        uint32_t cand = pos + tz;
        if (m == 2u || memcmp(s->ptr + cand + 1u, from->ptr + 1u, m - 2u) == 0) {
          VERIN_PUSH_HIT(cand);
          uint32_t after = cand + m;
          if (after >= next_pos) { next_pos = after; break; }
          uint32_t skip_bits = after - pos;
          mask &= (~0u << skip_bits);
          continue;
        }
        mask &= mask - 1u;
      }
      pos = next_pos;
    }
  }
#elif defined(__wasm_simd128__)
  if (last_start >= 15u) {
    v128_t v0 = wasm_i8x16_splat((int8_t)c0);
    v128_t vl = wasm_i8x16_splat((int8_t)cl);
    while (pos + 15u <= last_start) {
      v128_t eq0 = wasm_i8x16_eq(wasm_v128_load(s->ptr + pos), v0);
      v128_t eql = wasm_i8x16_eq(wasm_v128_load(s->ptr + pos + m - 1u), vl);
      uint32_t mask = (uint32_t)wasm_i8x16_bitmask(wasm_v128_and(eq0, eql));
      if (!mask) { pos += 16u; continue; }
      uint32_t next_pos = pos + 16u;
      while (mask) {
        uint32_t tz = (uint32_t)__builtin_ctz(mask);
        uint32_t cand = pos + tz;
        if (m == 2u || memcmp(s->ptr + cand + 1u, from->ptr + 1u, m - 2u) == 0) {
          VERIN_PUSH_HIT(cand);
          uint32_t after = cand + m;
          if (after >= next_pos) { next_pos = after; break; }
          uint32_t skip_bits = after - pos;
          mask &= (~0u << skip_bits);
          continue;
        }
        mask &= mask - 1u;
      }
      pos = next_pos;
    }
  }
#endif
  while (pos <= last_start) {
    const char* p = (const char*)memchr(s->ptr + pos, c0, (size_t)(last_start - pos + 1u));
    if (!p) break;
    uint32_t cand = (uint32_t)(p - s->ptr);
    if ((unsigned char)s->ptr[cand + m - 1u] == cl && (m == 2u || memcmp(s->ptr + cand + 1u, from->ptr + 1u, m - 2u) == 0)) {
      VERIN_PUSH_HIT(cand);
      pos = cand + m;
    } else {
      pos = cand + 1u;
    }
  }
#undef VERIN_PUSH_HIT
  if (count == 0u) return verin_tag_ptr(VERIN_TAG_STR, s);
  uint32_t out_len = n - count * m + count * to->len;
  char* buf = (char*)verin_arena_alloc(&h->arena, (size_t)out_len + 1u);
  char* dst = buf;
  uint32_t cur = 0u;
  for (uint32_t k = 0; k < count; k++) {
    uint32_t hpos = hits[k];
    uint32_t chunk = hpos - cur;
    if (chunk > 0u) { memcpy(dst, s->ptr + cur, chunk); dst += chunk; }
    if (to->len > 0u) { memcpy(dst, to->ptr, to->len); dst += to->len; }
    cur = hpos + m;
  }
  uint32_t rem = n - cur;
  if (rem > 0u) { memcpy(dst, s->ptr + cur, rem); dst += rem; }
  *dst = '\0';
  uint32_t flags = (s->flags & to->flags & VERIN_STR_ASCII);
  return verin_tag_ptr(VERIN_TAG_STR, verin_str_alloc_arena(h, buf, out_len, flags));
}

VerinVal verin_str_before(VerinRtHeader* h, VerinVal sv, VerinVal dv) {
  int32_t idx = verin_str_index_of(h, sv, dv, 0);
  if (idx < 0) return verin_to_str(h, sv);
  return verin_str_slice3(h, sv, 0, idx);
}

VerinVal verin_str_after(VerinRtHeader* h, VerinVal sv, VerinVal dv) {
  int32_t idx = verin_str_index_of(h, sv, dv, 0);
  if (idx < 0) return verin_str_lit(h, "", 0);
  VerinStr* d = verin_val_to_sstr(h, dv);
  return verin_str_slice2(h, sv, idx + (int32_t)d->len);
}

static inline int hex_val(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

static inline bool is_uri_unreserved(uint8_t c) {
  return (unsigned)(c - 'A') < 26u || (unsigned)(c - 'a') < 26u || (unsigned)(c - '0') < 10u ||
         c == '-' || c == '_' || c == '.' || c == '!' || c == '~' || c == '*' || c == '\'' || c == '(' || c == ')';
}

static inline uint32_t scan_uri_unreserved(const char* p, uint32_t i, uint32_t n) {
  /* Bet 161: 6-op vpshufb/i8x16.swizzle 256-bit bitmap for encodeURIComponent unreserved set! */
#if defined(__AVX2__)
  const __m256i v0f = _mm256_set1_epi8(0x0f);
  const __m256i vzero = _mm256_setzero_si256();
  const __m256i vlut = _mm256_setr_epi8(
    (char)0xa8, (char)0xfc, (char)0xf8, (char)0xf8, (char)0xf8, (char)0xf8, (char)0xf8, (char)0xfc,
    (char)0xfc, (char)0xfc, (char)0xf4, (char)0x50, (char)0x50, (char)0x54, (char)0xd4, (char)0x70,
    (char)0xa8, (char)0xfc, (char)0xf8, (char)0xf8, (char)0xf8, (char)0xf8, (char)0xf8, (char)0xfc,
    (char)0xfc, (char)0xfc, (char)0xf4, (char)0x50, (char)0x50, (char)0x54, (char)0xd4, (char)0x70);
  const __m256i vhibit = _mm256_setr_epi8(
    1, 2, 4, 8, 16, 32, 64, (char)0x80, 0, 0, 0, 0, 0, 0, 0, 0,
    1, 2, 4, 8, 16, 32, 64, (char)0x80, 0, 0, 0, 0, 0, 0, 0, 0);
  while (i + 32u <= n) {
    __m256i v = _mm256_loadu_si256((const __m256i*)(p + i));
    __m256i row = _mm256_shuffle_epi8(vlut, _mm256_and_si256(v, v0f));
    __m256i bit = _mm256_shuffle_epi8(vhibit, _mm256_and_si256(_mm256_srli_epi16(v, 4), v0f));
    uint32_t bad = (uint32_t)_mm256_movemask_epi8(_mm256_cmpeq_epi8(_mm256_and_si256(row, bit), vzero));
    if (bad) return i + (uint32_t)__builtin_ctz(bad);
    i += 32u;
  }
#elif defined(__SSSE3__)
  const __m128i v0f = _mm_set1_epi8(0x0f);
  const __m128i vzero = _mm_setzero_si128();
  const __m128i vlut = _mm_setr_epi8(
    (char)0xa8, (char)0xfc, (char)0xf8, (char)0xf8, (char)0xf8, (char)0xf8, (char)0xf8, (char)0xfc,
    (char)0xfc, (char)0xfc, (char)0xf4, (char)0x50, (char)0x50, (char)0x54, (char)0xd4, (char)0x70);
  const __m128i vhibit = _mm_setr_epi8(1, 2, 4, 8, 16, 32, 64, (char)0x80, 0, 0, 0, 0, 0, 0, 0, 0);
  while (i + 16u <= n) {
    __m128i v = _mm_loadu_si128((const __m128i*)(p + i));
    __m128i row = _mm_shuffle_epi8(vlut, _mm_and_si128(v, v0f));
    __m128i bit = _mm_shuffle_epi8(vhibit, _mm_and_si128(_mm_srli_epi16(v, 4), v0f));
    uint32_t bad = (uint32_t)_mm_movemask_epi8(_mm_cmpeq_epi8(_mm_and_si128(row, bit), vzero));
    if (bad) return i + (uint32_t)__builtin_ctz(bad);
    i += 16u;
  }
#elif defined(__SSE2__)
  __m128i vAm1 = _mm_set1_epi8('A' - 1), vZp1 = _mm_set1_epi8('Z' + 1);
  __m128i vam1 = _mm_set1_epi8('a' - 1), vzp1 = _mm_set1_epi8('z' + 1);
  __m128i v0m1 = _mm_set1_epi8('0' - 1), v9p1 = _mm_set1_epi8('9' + 1);
  __m128i vdash = _mm_set1_epi8('-'), vund = _mm_set1_epi8('_');
  __m128i vdot = _mm_set1_epi8('.'), vtil = _mm_set1_epi8('~');
  while (i + 16u <= n) {
    __m128i v = _mm_loadu_si128((const __m128i*)(p + i));
    __m128i ok = _mm_or_si128(
      _mm_or_si128(_mm_and_si128(_mm_cmpgt_epi8(v, vAm1), _mm_cmpgt_epi8(vZp1, v)),
                   _mm_and_si128(_mm_cmpgt_epi8(v, vam1), _mm_cmpgt_epi8(vzp1, v))),
      _mm_or_si128(_mm_and_si128(_mm_cmpgt_epi8(v, v0m1), _mm_cmpgt_epi8(v9p1, v)),
                   _mm_or_si128(_mm_or_si128(_mm_cmpeq_epi8(v, vdash), _mm_cmpeq_epi8(v, vund)),
                                _mm_or_si128(_mm_cmpeq_epi8(v, vdot), _mm_cmpeq_epi8(v, vtil))))
    );
    uint32_t m = (uint32_t)_mm_movemask_epi8(ok);
    if (m != 0xffffu) return i + (uint32_t)__builtin_ctz(~m);
    i += 16u;
  }
#elif defined(__wasm_simd128__)
  const v128_t v0f = wasm_i8x16_splat(0x0f);
  const v128_t vzero = wasm_i8x16_splat(0);
  const v128_t vlut = wasm_i8x16_const(
    (int8_t)0xa8, (int8_t)0xfc, (int8_t)0xf8, (int8_t)0xf8, (int8_t)0xf8, (int8_t)0xf8, (int8_t)0xf8, (int8_t)0xfc,
    (int8_t)0xfc, (int8_t)0xfc, (int8_t)0xf4, (int8_t)0x50, (int8_t)0x50, (int8_t)0x54, (int8_t)0xd4, (int8_t)0x70);
  const v128_t vhibit = wasm_i8x16_const(1, 2, 4, 8, 16, 32, 64, (int8_t)0x80, 0, 0, 0, 0, 0, 0, 0, 0);
  while (i + 16u <= n) {
    v128_t v = wasm_v128_load(p + i);
    v128_t row = wasm_i8x16_swizzle(vlut, wasm_v128_and(v, v0f));
    v128_t bit = wasm_i8x16_swizzle(vhibit, wasm_u8x16_shr(v, 4));
    uint32_t bad = (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(wasm_v128_and(row, bit), vzero));
    if (bad) return i + (uint32_t)__builtin_ctz(bad);
    i += 16u;
  }
#endif
  while (i < n && is_uri_unreserved((uint8_t)p[i])) i++;
  return i;
}

VerinVal verin_str_uri_encode(VerinRtHeader* h, VerinVal sv) {
  static const char HEX[] = "0123456789ABCDEF";
  VerinStr* s = verin_val_to_sstr(h, sv);
  uint32_t n = s->len;
  uint32_t i = scan_uri_unreserved(s->ptr, 0, n);
  while (i < n && is_uri_unreserved((uint8_t)s->ptr[i])) i++;
  if (i == n) return verin_tag_ptr(VERIN_TAG_STR, s); /* Zero-copy fast path! */
  char* buf = (char*)verin_arena_alloc(&h->arena, (size_t)n * 3u + 1u);
  if (i > 0u) memcpy(buf, s->ptr, i);
  uint32_t out = i;
  const char* src = s->ptr;
#if defined(__AVX2__)
  const __m256i v0f = _mm256_set1_epi8(0x0f);
  const __m256i vzero = _mm256_setzero_si256();
  const __m256i vlut = _mm256_setr_epi8(
    (char)0xa8, (char)0xfc, (char)0xf8, (char)0xf8, (char)0xf8, (char)0xf8, (char)0xf8, (char)0xfc,
    (char)0xfc, (char)0xfc, (char)0xf4, (char)0x50, (char)0x50, (char)0x54, (char)0xd4, (char)0x70,
    (char)0xa8, (char)0xfc, (char)0xf8, (char)0xf8, (char)0xf8, (char)0xf8, (char)0xf8, (char)0xfc,
    (char)0xfc, (char)0xfc, (char)0xf4, (char)0x50, (char)0x50, (char)0x54, (char)0xd4, (char)0x70);
  const __m256i vhibit = _mm256_setr_epi8(
    1, 2, 4, 8, 16, 32, 64, (char)0x80, 0, 0, 0, 0, 0, 0, 0, 0,
    1, 2, 4, 8, 16, 32, 64, (char)0x80, 0, 0, 0, 0, 0, 0, 0, 0);
  while (i + 32u <= n) {
    __m256i v = _mm256_loadu_si256((const __m256i*)(src + i));
    __m256i row = _mm256_shuffle_epi8(vlut, _mm256_and_si256(v, v0f));
    __m256i bit = _mm256_shuffle_epi8(vhibit, _mm256_and_si256(_mm256_srli_epi16(v, 4), v0f));
    uint32_t bad = (uint32_t)_mm256_movemask_epi8(_mm256_cmpeq_epi8(_mm256_and_si256(row, bit), vzero));
    if (!bad) {
      _mm256_storeu_si256((__m256i*)(buf + out), v);
      i += 32u;
      out += 32u;
      continue;
    }
    uint32_t off = 0u;
    while (bad) {
      uint32_t tz = (uint32_t)__builtin_ctz(bad);
      uint32_t lit = tz - off;
      if (lit > 0u) {
        if (lit <= 8u && off <= 24u) {
          uint64_t w; memcpy(&w, src + i + off, 8u); memcpy(buf + out, &w, 8u);
        } else if (lit <= 16u && off <= 16u) {
          __m128i w = _mm_loadu_si128((const __m128i*)(src + i + off));
          _mm_storeu_si128((__m128i*)(buf + out), w);
        } else {
          memcpy(buf + out, src + i + off, lit);
        }
        out += lit;
      }
      uint8_t c = (uint8_t)src[i + tz];
      buf[out] = '%';
      buf[out + 1] = HEX[c >> 4];
      buf[out + 2] = HEX[c & 0x0fu];
      out += 3u;
      off = tz + 1u;
      bad &= bad - 1u;
    }
    i += off;
  }
#elif defined(__SSSE3__)
  const __m128i v0f = _mm_set1_epi8(0x0f);
  const __m128i vzero = _mm_setzero_si128();
  const __m128i vlut = _mm_setr_epi8(
    (char)0xa8, (char)0xfc, (char)0xf8, (char)0xf8, (char)0xf8, (char)0xf8, (char)0xf8, (char)0xfc,
    (char)0xfc, (char)0xfc, (char)0xf4, (char)0x50, (char)0x50, (char)0x54, (char)0xd4, (char)0x70);
  const __m128i vhibit = _mm_setr_epi8(1, 2, 4, 8, 16, 32, 64, (char)0x80, 0, 0, 0, 0, 0, 0, 0, 0);
  while (i + 16u <= n) {
    __m128i v = _mm_loadu_si128((const __m128i*)(src + i));
    __m128i row = _mm_shuffle_epi8(vlut, _mm_and_si128(v, v0f));
    __m128i bit = _mm_shuffle_epi8(vhibit, _mm_and_si128(_mm_srli_epi16(v, 4), v0f));
    uint32_t bad = (uint32_t)_mm_movemask_epi8(_mm_cmpeq_epi8(_mm_and_si128(row, bit), vzero));
    if (!bad) {
      _mm_storeu_si128((__m128i*)(buf + out), v);
      i += 16u;
      out += 16u;
      continue;
    }
    uint32_t off = 0u;
    while (bad) {
      uint32_t tz = (uint32_t)__builtin_ctz(bad);
      uint32_t lit = tz - off;
      if (lit > 0u) {
        if (lit <= 8u && off <= 8u) {
          uint64_t w; memcpy(&w, src + i + off, 8u); memcpy(buf + out, &w, 8u);
        } else {
          memcpy(buf + out, src + i + off, lit);
        }
        out += lit;
      }
      uint8_t c = (uint8_t)src[i + tz];
      buf[out] = '%';
      buf[out + 1] = HEX[c >> 4];
      buf[out + 2] = HEX[c & 0x0fu];
      out += 3u;
      off = tz + 1u;
      bad &= bad - 1u;
    }
    i += off;
  }
#elif defined(__wasm_simd128__)
  const v128_t v0f = wasm_i8x16_splat(0x0f);
  const v128_t vzero = wasm_i8x16_splat(0);
  const v128_t vlut = wasm_i8x16_const(
    (int8_t)0xa8, (int8_t)0xfc, (int8_t)0xf8, (int8_t)0xf8, (int8_t)0xf8, (int8_t)0xf8, (int8_t)0xf8, (int8_t)0xfc,
    (int8_t)0xfc, (int8_t)0xfc, (int8_t)0xf4, (int8_t)0x50, (int8_t)0x50, (int8_t)0x54, (int8_t)0xd4, (int8_t)0x70);
  const v128_t vhibit = wasm_i8x16_const(1, 2, 4, 8, 16, 32, 64, (int8_t)0x80, 0, 0, 0, 0, 0, 0, 0, 0);
  while (i + 16u <= n) {
    v128_t v = wasm_v128_load(src + i);
    v128_t row = wasm_i8x16_swizzle(vlut, wasm_v128_and(v, v0f));
    v128_t bit = wasm_i8x16_swizzle(vhibit, wasm_u8x16_shr(v, 4));
    uint32_t bad = (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(wasm_v128_and(row, bit), vzero));
    if (!bad) {
      wasm_v128_store(buf + out, v);
      i += 16u;
      out += 16u;
      continue;
    }
    uint32_t off = 0u;
    while (bad) {
      uint32_t tz = (uint32_t)__builtin_ctz(bad);
      uint32_t lit = tz - off;
      if (lit > 0u) {
        if (lit <= 8u && off <= 8u) {
          uint64_t w; memcpy(&w, src + i + off, 8u); memcpy(buf + out, &w, 8u);
        } else {
          memcpy(buf + out, src + i + off, lit);
        }
        out += lit;
      }
      uint8_t c = (uint8_t)src[i + tz];
      buf[out] = '%';
      buf[out + 1] = HEX[c >> 4];
      buf[out + 2] = HEX[c & 0x0fu];
      out += 3u;
      off = tz + 1u;
      bad &= bad - 1u;
    }
    i += off;
  }
#endif
  while (i < n) {
    uint8_t c = (uint8_t)src[i];
    if (is_uri_unreserved(c)) {
      buf[out++] = (char)c;
    } else {
      buf[out] = '%';
      buf[out + 1] = HEX[c >> 4];
      buf[out + 2] = HEX[c & 0x0fu];
      out += 3u;
    }
    i++;
  }
  buf[out] = '\0';
  return verin_tag_ptr(VERIN_TAG_STR, verin_str_alloc_arena(h, buf, out, VERIN_STR_ASCII));
}

VerinVal verin_str_uri_decode(VerinRtHeader* h, VerinVal sv) {
  /* Bet 155: Branchless 256B hex LUT + SIMD 32B/16B `%` fused scan+copy + single-pass ASCII flag! */
  static const int8_t HEX_LUT[256] = {
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
     0, 1, 2, 3, 4, 5, 6, 7, 8, 9,-1,-1,-1,-1,-1,-1,
    -1,10,11,12,13,14,15,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,10,11,12,13,14,15,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1
  };
  VerinStr* s = verin_val_to_sstr(h, sv);
  const char* hit = (const char*)memchr(s->ptr, '%', s->len);
  if (!hit) return verin_tag_ptr(VERIN_TAG_STR, s);
  char* buf = (char*)verin_arena_alloc(&h->arena, (size_t)s->len + 1u);
  uint32_t out = (uint32_t)(hit - s->ptr);
  if (out > 0u) memcpy(buf, s->ptr, out);
  const char* cur = hit;
  const char* end = s->ptr + s->len;
  uint32_t in_ascii = s->flags & VERIN_STR_ASCII;
  uint8_t dec_or = 0u;
#if defined(__AVX2__)
  const __m256i vpct = _mm256_set1_epi8('%');
#elif defined(__SSE2__)
  const __m128i vpct = _mm_set1_epi8('%');
#elif defined(__wasm_simd128__)
  const v128_t vpct = wasm_i8x16_splat('%');
#endif
  while (cur < end) {
    /* cur points at '%' on loop entry after first hit, or after SIMD chunk hits '%' */
    if (*cur == '%') {
      if (cur + 2 < end) {
        int hi = HEX_LUT[(uint8_t)cur[1]];
        int lo = HEX_LUT[(uint8_t)cur[2]];
        if ((hi | lo) < 0) return verin_tag_ptr(VERIN_TAG_STR, s); /* invalid escape -> return original */
        uint8_t dec = (uint8_t)((hi << 4) | lo);
        dec_or |= dec;
        buf[out++] = (char)dec;
        cur += 3;
      } else {
        buf[out++] = '%';
        cur += 1;
      }
    }
    /* Fused SIMD 32B/16B scan: fast 32B store when no '%', else drain ALL '%' inside the chunk! */
#if defined(__AVX2__)
    while (cur + 32 <= end) {
      __m256i v = _mm256_loadu_si256((const __m256i*)cur);
      uint32_t mask = (uint32_t)_mm256_movemask_epi8(_mm256_cmpeq_epi8(v, vpct));
      if (!mask) {
        _mm256_storeu_si256((__m256i*)(buf + out), v);
        cur += 32;
        out += 32;
        continue;
      }
      uint32_t off = 0u;
      while (mask) {
        uint32_t tz = (uint32_t)__builtin_ctz(mask);
        uint32_t lit = tz - off;
        if (lit > 0u) {
          if (lit <= 8u && off <= 24u) {
            uint64_t w; memcpy(&w, cur + off, 8u); memcpy(buf + out, &w, 8u);
          } else if (lit <= 16u && off <= 16u) {
            __m128i w = _mm_loadu_si128((const __m128i*)(cur + off));
            _mm_storeu_si128((__m128i*)(buf + out), w);
          } else {
            memcpy(buf + out, cur + off, lit);
          }
          out += lit;
        }
        const char* p = cur + tz;
        if (p + 2 < end) {
          int hi = HEX_LUT[(uint8_t)p[1]];
          int lo = HEX_LUT[(uint8_t)p[2]];
          if ((hi | lo) < 0) return verin_tag_ptr(VERIN_TAG_STR, s);
          uint8_t dec = (uint8_t)((hi << 4) | lo);
          dec_or |= dec;
          buf[out++] = (char)dec;
          off = tz + 3u;
        } else {
          buf[out++] = '%';
          off = tz + 1u;
        }
        if (off >= 32u) break;
        mask &= (~0u << off);
      }
      cur += off;
    }
#elif defined(__SSE2__)
    while (cur + 16 <= end) {
      __m128i v = _mm_loadu_si128((const __m128i*)cur);
      uint32_t mask = (uint32_t)_mm_movemask_epi8(_mm_cmpeq_epi8(v, vpct));
      if (!mask) {
        _mm_storeu_si128((__m128i*)(buf + out), v);
        cur += 16;
        out += 16;
        continue;
      }
      uint32_t off = 0u;
      while (mask) {
        uint32_t tz = (uint32_t)__builtin_ctz(mask);
        uint32_t lit = tz - off;
        if (lit > 0u) {
          if (lit <= 8u && off <= 8u) {
            uint64_t w; memcpy(&w, cur + off, 8u); memcpy(buf + out, &w, 8u);
          } else {
            memcpy(buf + out, cur + off, lit);
          }
          out += lit;
        }
        const char* p = cur + tz;
        if (p + 2 < end) {
          int hi = HEX_LUT[(uint8_t)p[1]];
          int lo = HEX_LUT[(uint8_t)p[2]];
          if ((hi | lo) < 0) return verin_tag_ptr(VERIN_TAG_STR, s);
          uint8_t dec = (uint8_t)((hi << 4) | lo);
          dec_or |= dec;
          buf[out++] = (char)dec;
          off = tz + 3u;
        } else {
          buf[out++] = '%';
          off = tz + 1u;
        }
        if (off >= 16u) break;
        mask &= (0xffffu << off) & 0xffffu;
      }
      cur += off;
    }
#elif defined(__wasm_simd128__)
    while (cur + 16 <= end) {
      v128_t v = wasm_v128_load(cur);
      uint32_t mask = (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(v, vpct));
      if (!mask) {
        wasm_v128_store(buf + out, v);
        cur += 16;
        out += 16;
        continue;
      }
      uint32_t off = 0u;
      while (mask) {
        uint32_t tz = (uint32_t)__builtin_ctz(mask);
        uint32_t lit = tz - off;
        if (lit > 0u) {
          if (lit <= 8u && off <= 8u) {
            uint64_t w; memcpy(&w, cur + off, 8u); memcpy(buf + out, &w, 8u);
          } else {
            memcpy(buf + out, cur + off, lit);
          }
          out += lit;
        }
        const char* p = cur + tz;
        if (p + 2 < end) {
          int hi = HEX_LUT[(uint8_t)p[1]];
          int lo = HEX_LUT[(uint8_t)p[2]];
          if ((hi | lo) < 0) return verin_tag_ptr(VERIN_TAG_STR, s);
          uint8_t dec = (uint8_t)((hi << 4) | lo);
          dec_or |= dec;
          buf[out++] = (char)dec;
          off = tz + 3u;
        } else {
          buf[out++] = '%';
          off = tz + 1u;
        }
        if (off >= 16u) break;
        mask &= (0xffffu << off) & 0xffffu;
      }
      cur += off;
    }
#endif
    while (cur < end && *cur != '%') {
      buf[out++] = *cur++;
    }
  }
  buf[out] = '\0';
  uint32_t out_ascii = in_ascii ? (((dec_or & 0x80u) == 0u) ? VERIN_STR_ASCII : 0u)
                                : (is_all_ascii(buf, out) ? VERIN_STR_ASCII : 0u);
  return verin_tag_ptr(VERIN_TAG_STR, verin_str_alloc_arena(h, buf, out, out_ascii));
}

int32_t verin_str_is_int(VerinRtHeader* h, VerinVal sv) {
  VerinStr* s = verin_val_to_sstr(h, sv);
  uint32_t n = s->len;
  if (n == 0u) return 0;
  uint32_t i = (s->ptr[0] == '-') ? 1u : 0u;
  if (i == n) return 0;
  const char* p = s->ptr;
#if defined(__AVX2__)
  if (n - i >= 32u) {
    __m256i v0m1 = _mm256_set1_epi8('0' - 1), v9p1 = _mm256_set1_epi8('9' + 1);
    for (; i + 32u <= n; i += 32u) {
      __m256i v = _mm256_loadu_si256((const __m256i*)(p + i));
      if ((uint32_t)_mm256_movemask_epi8(_mm256_and_si256(_mm256_cmpgt_epi8(v, v0m1), _mm256_cmpgt_epi8(v9p1, v))) != 0xffffffffu) return 0;
    }
  }
#elif defined(__SSE2__)
  if (n - i >= 16u) {
    __m128i v0m1 = _mm_set1_epi8('0' - 1), v9p1 = _mm_set1_epi8('9' + 1);
    for (; i + 16u <= n; i += 16u) {
      __m128i v = _mm_loadu_si128((const __m128i*)(p + i));
      if (_mm_movemask_epi8(_mm_and_si128(_mm_cmpgt_epi8(v, v0m1), _mm_cmpgt_epi8(v9p1, v))) != 0xffff) return 0;
    }
  }
#elif defined(__wasm_simd128__)
  if (n - i >= 16u) {
    v128_t v0 = wasm_i8x16_splat('0'), v10 = wasm_i8x16_splat(10);
    for (; i + 16u <= n; i += 16u) {
      if (wasm_i8x16_bitmask(wasm_u8x16_lt(wasm_i8x16_sub(wasm_v128_load(p + i), v0), v10)) != 0xffff) return 0;
    }
  }
#endif
  for (; i < n; i++) {
    if (p[i] < '0' || p[i] > '9') return 0;
  }
  return 1;
}

typedef struct {
  char pat[256];
  uint32_t len;
  regex_t re;
  bool valid;
  bool is_charclass;     /* fast 256-bit bitmap for ^[...]+$ / ^[...]*$ */
  bool require_nonempty; /* '+' vs '*' */
  uint64_t bitmap[4];
} VerinRegexCacheEntry;

static VerinRegexCacheEntry verin_re_cache[16];
static uint32_t verin_re_next = 0;

static bool try_compile_charclass(const char* p, uint32_t len, uint64_t bm[4], bool* req_nonempty) {
  /* Matches simple anchored ASCII class: ^[<chars/ranges>]+$ or ^[<chars/ranges>]*$ */
  if (len < 5 || p[0] != '^' || p[1] != '[' || p[len - 1] != '$') return false;
  char q = p[len - 2];
  if (q != '+' && q != '*') return false;
  if (p[len - 3] != ']') return false;
  *req_nonempty = (q == '+');
  bm[0] = bm[1] = bm[2] = bm[3] = 0;
  uint32_t i = 2;
  uint32_t end = len - 3;
  bool negate = false;
  if (i < end && p[i] == '^') { negate = true; i++; }
  while (i < end) {
    uint8_t c = (uint8_t)p[i];
    if (c == '\\' && i + 3 < end && p[i + 1] == 'x') {
      int hi = hex_val(p[i + 2]), lo = hex_val(p[i + 3]);
      if (hi < 0 || lo < 0) return false;
      c = (uint8_t)((hi << 4) | lo);
      i += 4;
    } else if (c == '\\' && i + 1 < end) {
      char nx = p[i + 1];
      if (nx == 'd' || nx == 'w' || nx == 's' || nx == 'D' || nx == 'W' || nx == 'S' || nx == 'u') return false;
      c = (uint8_t)nx;
      i += 2;
    } else {
      i++;
    }
    if (i + 1 < end && p[i] == '-') {
      i++;
      uint8_t hi_c = (uint8_t)p[i];
      if (hi_c == '\\' && i + 3 < end && p[i + 1] == 'x') {
        int hi = hex_val(p[i + 2]), lo = hex_val(p[i + 3]);
        if (hi < 0 || lo < 0) return false;
        hi_c = (uint8_t)((hi << 4) | lo);
        i += 4;
      } else if (hi_c == '\\' && i + 1 < end) {
        hi_c = (uint8_t)p[i + 1];
        i += 2;
      } else {
        i++;
      }
      for (uint32_t x = c; x <= hi_c; x++) bm[x >> 6] |= (1ULL << (x & 63u));
    } else {
      bm[c >> 6] |= (1ULL << (c & 63u));
    }
  }
  if (negate) {
    bm[0] = ~bm[0]; bm[1] = ~bm[1]; bm[2] = ~bm[2]; bm[3] = ~bm[3];
  }
  return true;
}

static inline int32_t verin_match_num_raw(const char* p, uint32_t len, int32_t kind) {
  if (len == 0) return 0;
  uint32_t i = 0;
  if (kind == 0) { /* ^[0-9]+$ */
    for (; i < len; i++) {
      if ((uint8_t)(p[i] - '0') >= 10u) return 0;
    }
    return 1;
  }
  if (kind == 1 || kind == 4 || kind == 5 || kind == 6) {
    if (p[i] == '-') i++;
  } else if (kind == 2 || kind == 7) {
    if (p[i] == '-' || p[i] == '+') i++;
  }
  if (i >= len) return 0;
  if (kind == 3 || kind == 4 || kind == 5 || kind == 6) {
    /* (0|[1-9][0-9]*) */
    if (p[i] == '0') {
      i++;
    } else if ((uint8_t)(p[i] - '1') < 9u) {
      i++;
      while (i < len && (uint8_t)(p[i] - '0') < 10u) i++;
    } else {
      return 0;
    }
  } else {
    /* [0-9]+ */
    if ((uint8_t)(p[i] - '0') >= 10u) return 0;
    i++;
    while (i < len && (uint8_t)(p[i] - '0') < 10u) i++;
  }
  if (kind == 1 || kind == 2 || kind == 3 || kind == 4) return i == len ? 1 : 0;
  if (kind == 6 || kind == 8) {
    if (i == len) return 1;
  }
  /* Require \.[0-9]+ */
  if (i >= len || p[i] != '.') return 0;
  i++;
  if (i >= len || (uint8_t)(p[i] - '0') >= 10u) return 0;
  i++;
  while (i < len && (uint8_t)(p[i] - '0') < 10u) i++;
  return i == len ? 1 : 0;
}

static int32_t try_match_num_pat(const char* p, uint32_t len) {
  if (len < 8 || p[0] != '^' || p[len - 1] != '$') return -1;
  if (len == 8 && memcmp(p, "^[0-9]+$", 8) == 0) return 0;
  if (len == 10 && memcmp(p, "^-?[0-9]+$", 10) == 0) return 1;
  if (len == 13 && memcmp(p, "^[+-]?[0-9]+$", 13) == 0) return 2;
  if (len == 17 && memcmp(p, "^(0|[1-9][0-9]*)$", 17) == 0) return 3;
  if (len == 19 && memcmp(p, "^-?(0|[1-9][0-9]*)$", 19) == 0) return 4;
  if (len == 27 && memcmp(p, "^-?(0|[1-9][0-9]*)\\.[0-9]+$", 27) == 0) return 5;
  if (len == 30 && memcmp(p, "^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$", 30) == 0) return 6;
  if (len == 21 && memcmp(p, "^[+-]?[0-9]+\\.[0-9]+$", 21) == 0) return 7;
  if (len == 19 && memcmp(p, "^[0-9]+(\\.[0-9]+)?$", 19) == 0) return 8;
  return -1;
}

int32_t verin_str_match_num(VerinRtHeader* h, VerinVal sv, int32_t kind) {
  VerinStr* s = verin_val_to_sstr(h, sv);
  return verin_match_num_raw(s->ptr, s->len, kind);
}

/* Exact 256-bit byte-set scanner: returns first pos in [start, len) whose membership == want_in (or len).
 * Uses AVX2 (32B/iter), SSSE3 (16B/iter), or WASM SIMD128 (16B/iter) vpshufb/swizzle bitmap lookup. */
static inline uint32_t verin_scan_bitmap256_first(
    const uint8_t* p, uint32_t start, uint32_t len, const uint8_t bm[32], int want_in) {
  uint32_t pos = start;
#if defined(__AVX2__) || defined(__SSSE3__) || defined(__wasm_simd128__)
  if (len - pos >= 16u) {
    uint64_t hi2 = 0, hi3 = 0;
    memcpy(&hi2, bm + 16, 8);
    memcpy(&hi3, bm + 24, 8);
    int ascii_only = ((hi2 | hi3) == 0ULL);
#if defined(__AVX2__)
    if (len - pos >= 32u) {
      const __m256i vbm0 = _mm256_broadcastsi128_si256(_mm_loadu_si128((const __m128i*)bm));
      const __m256i vbit = _mm256_setr_epi8(
        1, 2, 4, 8, 16, 32, 64, (char)0x80, 0, 0, 0, 0, 0, 0, 0, 0,
        1, 2, 4, 8, 16, 32, 64, (char)0x80, 0, 0, 0, 0, 0, 0, 0, 0);
      const __m256i m07 = _mm256_set1_epi8(0x07);
      const __m256i m0f = _mm256_set1_epi8(0x0f);
      const __m256i m80 = _mm256_set1_epi8((char)0x80);
      const __m256i zero = _mm256_setzero_si256();
      if (ascii_only) {
        for (; pos + 32u <= len; pos += 32u) {
          __m256i v = _mm256_loadu_si256((const __m256i*)(p + pos));
          __m256i idx = _mm256_or_si256(_mm256_and_si256(_mm256_srli_epi16(v, 3), m0f), _mm256_and_si256(v, m80));
          __m256i lut = _mm256_shuffle_epi8(vbm0, idx);
          __m256i bit = _mm256_shuffle_epi8(vbit, _mm256_and_si256(v, m07));
          uint32_t miss = (uint32_t)_mm256_movemask_epi8(_mm256_cmpeq_epi8(_mm256_and_si256(lut, bit), zero));
          uint32_t stop = want_in ? ~miss : miss;
          if (stop != 0u) return pos + (uint32_t)__builtin_ctz(stop);
        }
      } else {
        const __m256i vbm1 = _mm256_broadcastsi128_si256(_mm_loadu_si128((const __m128i*)(bm + 16)));
        for (; pos + 32u <= len; pos += 32u) {
          __m256i v = _mm256_loadu_si256((const __m256i*)(p + pos));
          __m256i bidx = _mm256_and_si256(_mm256_srli_epi16(v, 3), m0f);
          __m256i hif = _mm256_and_si256(v, m80);
          __m256i lut0 = _mm256_shuffle_epi8(vbm0, _mm256_or_si256(bidx, hif));
          __m256i lut1 = _mm256_shuffle_epi8(vbm1, _mm256_or_si256(bidx, _mm256_xor_si256(hif, m80)));
          __m256i bit = _mm256_shuffle_epi8(vbit, _mm256_and_si256(v, m07));
          uint32_t miss = (uint32_t)_mm256_movemask_epi8(_mm256_cmpeq_epi8(_mm256_and_si256(_mm256_or_si256(lut0, lut1), bit), zero));
          uint32_t stop = want_in ? ~miss : miss;
          if (stop != 0u) return pos + (uint32_t)__builtin_ctz(stop);
        }
      }
    }
#endif
#if defined(__SSSE3__)
    if (len - pos >= 16u) {
      const __m128i vbm0 = _mm_loadu_si128((const __m128i*)bm);
      const __m128i vbit = _mm_setr_epi8(1, 2, 4, 8, 16, 32, 64, (char)0x80, 0, 0, 0, 0, 0, 0, 0, 0);
      const __m128i m07 = _mm_set1_epi8(0x07);
      const __m128i m0f = _mm_set1_epi8(0x0f);
      const __m128i m80 = _mm_set1_epi8((char)0x80);
      const __m128i zero = _mm_setzero_si128();
      if (ascii_only) {
        for (; pos + 16u <= len; pos += 16u) {
          __m128i v = _mm_loadu_si128((const __m128i*)(p + pos));
          __m128i idx = _mm_or_si128(_mm_and_si128(_mm_srli_epi16(v, 3), m0f), _mm_and_si128(v, m80));
          __m128i lut = _mm_shuffle_epi8(vbm0, idx);
          __m128i bit = _mm_shuffle_epi8(vbit, _mm_and_si128(v, m07));
          uint32_t miss = (uint32_t)_mm_movemask_epi8(_mm_cmpeq_epi8(_mm_and_si128(lut, bit), zero));
          uint32_t stop = want_in ? ((~miss) & 0xffffu) : miss;
          if (stop != 0u) return pos + (uint32_t)__builtin_ctz(stop);
        }
      } else {
        const __m128i vbm1 = _mm_loadu_si128((const __m128i*)(bm + 16));
        for (; pos + 16u <= len; pos += 16u) {
          __m128i v = _mm_loadu_si128((const __m128i*)(p + pos));
          __m128i bidx = _mm_and_si128(_mm_srli_epi16(v, 3), m0f);
          __m128i hif = _mm_and_si128(v, m80);
          __m128i lut0 = _mm_shuffle_epi8(vbm0, _mm_or_si128(bidx, hif));
          __m128i lut1 = _mm_shuffle_epi8(vbm1, _mm_or_si128(bidx, _mm_xor_si128(hif, m80)));
          __m128i bit = _mm_shuffle_epi8(vbit, _mm_and_si128(v, m07));
          uint32_t miss = (uint32_t)_mm_movemask_epi8(_mm_cmpeq_epi8(_mm_and_si128(_mm_or_si128(lut0, lut1), bit), zero));
          uint32_t stop = want_in ? ((~miss) & 0xffffu) : miss;
          if (stop != 0u) return pos + (uint32_t)__builtin_ctz(stop);
        }
      }
    }
#elif defined(__wasm_simd128__)
    if (len - pos >= 16u) {
      const v128_t vbm0 = wasm_v128_load(bm);
      const v128_t vbit = wasm_i8x16_const(1, 2, 4, 8, 16, 32, 64, (int8_t)-128, 0, 0, 0, 0, 0, 0, 0, 0);
      const v128_t m07 = wasm_i8x16_splat(0x07);
      const v128_t m1f = wasm_i8x16_splat(0x1f);
      const v128_t zero = wasm_i8x16_splat(0);
      if (ascii_only) {
        for (; pos + 16u <= len; pos += 16u) {
          v128_t v = wasm_v128_load(p + pos);
          v128_t idx = wasm_v128_and(wasm_u16x8_shr(v, 3), m1f);
          v128_t lut = wasm_i8x16_swizzle(vbm0, idx);
          v128_t bit = wasm_i8x16_swizzle(vbit, wasm_v128_and(v, m07));
          uint32_t miss = (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(wasm_v128_and(lut, bit), zero));
          uint32_t stop = want_in ? ((~miss) & 0xffffu) : miss;
          if (stop != 0u) return pos + (uint32_t)__builtin_ctz(stop);
        }
      } else {
        const v128_t vbm1 = wasm_v128_load(bm + 16);
        const v128_t m10 = wasm_i8x16_splat(0x10);
        for (; pos + 16u <= len; pos += 16u) {
          v128_t v = wasm_v128_load(p + pos);
          v128_t idx0 = wasm_v128_and(wasm_u16x8_shr(v, 3), m1f);
          v128_t lut = wasm_v128_or(wasm_i8x16_swizzle(vbm0, idx0), wasm_i8x16_swizzle(vbm1, wasm_v128_xor(idx0, m10)));
          v128_t bit = wasm_i8x16_swizzle(vbit, wasm_v128_and(v, m07));
          uint32_t miss = (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(wasm_v128_and(lut, bit), zero));
          uint32_t stop = want_in ? ((~miss) & 0xffffu) : miss;
          if (stop != 0u) return pos + (uint32_t)__builtin_ctz(stop);
        }
      }
    }
#endif
  }
#endif
  for (; pos < len; pos++) {
    uint8_t c = p[pos];
    int in = (bm[c >> 3] & (uint8_t)(1u << (c & 7u))) != 0;
    if (in == want_in) return pos;
  }
  return len;
}

/* Zero-false-positive 2-table nibble-LUT scanner for 5..8 distinct bytes (AVX2 / SSSE3 / WASM SIMD128). */
static inline uint32_t verin_scan_nibble8_first(
    const uint8_t* p, uint32_t start, uint32_t len, const uint8_t* s, uint32_t m, int want_in) {
  uint32_t pos = start;
  uint8_t lo_lut[16] = {0}, hi_lut[16] = {0};
  for (uint32_t k = 0; k < m; k++) {
    lo_lut[s[k] & 0x0fu] |= (uint8_t)(1u << k);
    hi_lut[s[k] >> 4]    |= (uint8_t)(1u << k);
  }
#if defined(__AVX2__)
  if (len - pos >= 32u) {
    const __m256i vlo = _mm256_broadcastsi128_si256(_mm_loadu_si128((const __m128i*)lo_lut));
    const __m256i vhi = _mm256_broadcastsi128_si256(_mm_loadu_si128((const __m128i*)hi_lut));
    const __m256i m0f = _mm256_set1_epi8(0x0f);
    const __m256i v0 = _mm256_setzero_si256();
    for (; pos + 32u <= len; pos += 32u) {
      __m256i ch = _mm256_loadu_si256((const __m256i*)(p + pos));
      __m256i lo = _mm256_shuffle_epi8(vlo, _mm256_and_si256(ch, m0f));
      __m256i hi = _mm256_shuffle_epi8(vhi, _mm256_and_si256(_mm256_srli_epi16(ch, 4), m0f));
      uint32_t miss = (uint32_t)_mm256_movemask_epi8(_mm256_cmpeq_epi8(_mm256_and_si256(lo, hi), v0));
      uint32_t stop = want_in ? ~miss : miss;
      if (stop != 0u) return pos + (uint32_t)__builtin_ctz(stop);
    }
  }
#endif
#if defined(__SSSE3__)
  if (len - pos >= 16u) {
    const __m128i vlo = _mm_loadu_si128((const __m128i*)lo_lut);
    const __m128i vhi = _mm_loadu_si128((const __m128i*)hi_lut);
    const __m128i m0f = _mm_set1_epi8(0x0f);
    const __m128i v0 = _mm_setzero_si128();
    for (; pos + 16u <= len; pos += 16u) {
      __m128i ch = _mm_loadu_si128((const __m128i*)(p + pos));
      __m128i lo = _mm_shuffle_epi8(vlo, _mm_and_si128(ch, m0f));
      __m128i hi = _mm_shuffle_epi8(vhi, _mm_and_si128(_mm_srli_epi16(ch, 4), m0f));
      uint32_t miss = (uint32_t)_mm_movemask_epi8(_mm_cmpeq_epi8(_mm_and_si128(lo, hi), v0));
      uint32_t stop = want_in ? ((~miss) & 0xffffu) : miss;
      if (stop != 0u) return pos + (uint32_t)__builtin_ctz(stop);
    }
  }
#elif defined(__wasm_simd128__)
  if (len - pos >= 16u) {
    const v128_t vlo = wasm_v128_load(lo_lut);
    const v128_t vhi = wasm_v128_load(hi_lut);
    const v128_t m0f = wasm_i8x16_splat(0x0f);
    const v128_t v0 = wasm_i8x16_splat(0);
    for (; pos + 16u <= len; pos += 16u) {
      v128_t ch = wasm_v128_load(p + pos);
      v128_t lo = wasm_i8x16_swizzle(vlo, wasm_v128_and(ch, m0f));
      v128_t hi = wasm_i8x16_swizzle(vhi, wasm_v128_and(wasm_u16x8_shr(ch, 4), m0f));
      uint32_t miss = (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(wasm_v128_and(lo, hi), v0));
      uint32_t stop = want_in ? ((~miss) & 0xffffu) : miss;
      if (stop != 0u) return pos + (uint32_t)__builtin_ctz(stop);
    }
  }
#endif
  for (; pos < len; pos++) {
    uint8_t c = p[pos];
    int in = (lo_lut[c & 0x0fu] & hi_lut[c >> 4]) != 0u;
    if (in == want_in) return pos;
  }
  return len;
}

static inline int32_t verin_rfind_byte_raw(const uint8_t* p, uint32_t n, uint8_t b) {
  int32_t i = (int32_t)n;
#if defined(__wasm_simd128__)
  if (i >= 16) {
    v128_t vb = wasm_i8x16_splat((int8_t)b);
    while (i >= 16) {
      i -= 16;
      int32_t mask = wasm_i8x16_bitmask(wasm_i8x16_eq(wasm_v128_load(p + i), vb));
      if (mask != 0) return i + (31 - __builtin_clz((unsigned)mask));
    }
  }
#elif defined(__AVX2__)
  if (i >= 32) {
    __m256i vb = _mm256_set1_epi8((char)b);
    while (i >= 32) {
      i -= 32;
      uint32_t mask = (uint32_t)_mm256_movemask_epi8(_mm256_cmpeq_epi8(_mm256_loadu_si256((const __m256i*)(p + i)), vb));
      if (mask != 0u) return i + (31 - __builtin_clz(mask));
    }
  }
#endif
#if defined(__SSE2__)
  if (i >= 16) {
    __m128i vb = _mm_set1_epi8((char)b);
    while (i >= 16) {
      i -= 16;
      uint32_t mask = (uint32_t)_mm_movemask_epi8(_mm_cmpeq_epi8(_mm_loadu_si128((const __m128i*)(p + i)), vb));
      if (mask != 0u) return i + (31 - __builtin_clz(mask));
    }
  }
#endif
  for (i = i - 1; i >= 0; i--) {
    if (p[i] == b) return i;
  }
  return -1;
}

int32_t verin_str_matches(VerinRtHeader* h, VerinVal sv, VerinVal pat_v) {
  VerinStr* s = verin_val_to_sstr(h, sv);
  VerinStr* p = verin_val_to_sstr(h, pat_v);
  int32_t nk = try_match_num_pat(p->ptr, p->len);
  if (nk >= 0) return verin_match_num_raw(s->ptr, s->len, nk);
  VerinRegexCacheEntry* ent = NULL;
  for (int i = 0; i < 16; i++) {
    if (verin_re_cache[i].valid && verin_re_cache[i].len == p->len &&
        (p->len == 0 || memcmp(verin_re_cache[i].pat, p->ptr, p->len) == 0)) {
      ent = &verin_re_cache[i];
      break;
    }
  }
  if (ent && ent->is_charclass) {
    if (ent->require_nonempty && s->len == 0) return 0;
    return verin_scan_bitmap256_first((const uint8_t*)s->ptr, 0u, s->len, (const uint8_t*)ent->bitmap, 0) == s->len ? 1 : 0;
  }
  regex_t* re = ent ? &ent->re : NULL;
  regex_t tmp_re;
  bool use_tmp = false;
  if (!re) {
    uint64_t bm[4];
    bool req_ne = false;
    if (p->len < sizeof(verin_re_cache[0].pat) && try_compile_charclass(p->ptr, p->len, bm, &req_ne)) {
      uint32_t slot = verin_re_next++ & 15u;
      if (verin_re_cache[slot].valid && !verin_re_cache[slot].is_charclass) regfree(&verin_re_cache[slot].re);
      memcpy(verin_re_cache[slot].pat, p->ptr, p->len);
      verin_re_cache[slot].len = p->len;
      verin_re_cache[slot].valid = true;
      verin_re_cache[slot].is_charclass = true;
      verin_re_cache[slot].require_nonempty = req_ne;
      memcpy(verin_re_cache[slot].bitmap, bm, sizeof(bm));
      if (req_ne && s->len == 0) return 0;
      return verin_scan_bitmap256_first((const uint8_t*)s->ptr, 0u, s->len, (const uint8_t*)bm, 0) == s->len ? 1 : 0;
    }
    char cpat[512];
    size_t out = 0;
    for (uint32_t i = 0; i < p->len && out + 2 < sizeof(cpat); i++) {
      if (p->ptr[i] == '\\' && i + 3 < p->len && p->ptr[i + 1] == 'x') {
        int hi = hex_val(p->ptr[i + 2]);
        int lo = hex_val(p->ptr[i + 3]);
        if (hi >= 0 && lo >= 0) {
          cpat[out++] = (char)((hi << 4) | lo);
          i += 3;
          continue;
        }
      }
      cpat[out++] = p->ptr[i];
    }
    cpat[out] = '\0';
    if (p->len < sizeof(verin_re_cache[0].pat)) {
      uint32_t slot = verin_re_next++ & 15u;
      if (verin_re_cache[slot].valid && !verin_re_cache[slot].is_charclass) regfree(&verin_re_cache[slot].re);
      verin_re_cache[slot].valid = false;
      verin_re_cache[slot].is_charclass = false;
      if (regcomp(&verin_re_cache[slot].re, cpat, REG_EXTENDED | REG_NOSUB) != 0) return 0;
      memcpy(verin_re_cache[slot].pat, p->ptr, p->len);
      verin_re_cache[slot].len = p->len;
      verin_re_cache[slot].valid = true;
      re = &verin_re_cache[slot].re;
    } else {
      if (regcomp(&tmp_re, cpat, REG_EXTENDED | REG_NOSUB) != 0) return 0;
      re = &tmp_re;
      use_tmp = true;
    }
  }
  char stack_buf[512];
  char* cstr = stack_buf;
  if (s->len < sizeof(stack_buf)) {
    if (s->len > 0) memcpy(stack_buf, s->ptr, s->len);
    stack_buf[s->len] = '\0';
  } else {
    cstr = (char*)verin_arena_alloc(&h->arena, (size_t)s->len + 1u);
    memcpy(cstr, s->ptr, s->len);
    cstr[s->len] = '\0';
  }
  int matched = (regexec(re, cstr, 0, NULL, 0) == 0) ? 1 : 0;
  if (use_tmp) regfree(&tmp_re);
  return matched;
}

typedef struct {
  char* buf;
  size_t len;
  size_t cap;
  bool on_heap;
} VerinStrBuf;

static __attribute__((noinline, cold)) void sb_grow(VerinStrBuf* sb, size_t need) {
  size_t ncap = sb->cap ? sb->cap * 2 : 256;
  while (ncap < need) ncap *= 2;
  if (sb->on_heap) {
    sb->buf = (char*)realloc(sb->buf, ncap);
  } else {
    char* nb = (char*)malloc(ncap);
    if (sb->len > 0) memcpy(nb, sb->buf, sb->len);
    sb->buf = nb;
    sb->on_heap = true;
  }
  sb->cap = ncap;
}

static inline void sb_reserve(VerinStrBuf* sb, size_t extra) {
  size_t need = sb->len + extra + 1;
  if (__builtin_expect(need > sb->cap, 0)) sb_grow(sb, need);
}

static inline void sb_push_char(VerinStrBuf* sb, char c) {
  sb_reserve(sb, 1);
  sb->buf[sb->len++] = c;
  sb->buf[sb->len] = '\0';
}

static void sb_append(VerinStrBuf* sb, const char* data, size_t n) {
  sb_reserve(sb, n);
  if (n > 0) memcpy(sb->buf + sb->len, data, n);
  sb->len += n;
  sb->buf[sb->len] = '\0';
}

static inline void sb_append_i64(VerinStrBuf* sb, int64_t iv) {
  sb_reserve(sb, 24);
  char* start = sb->buf + sb->len;
  char* end = verin_fmt_i64_to(start, iv);
  sb->len += (size_t)(end - start);
  *end = '\0';
}

static inline void sb_append_json_str(VerinStrBuf* sb, const char* ptr, uint32_t len) {
  uint32_t start = 0;
  uint32_t i = 0;
  bool opened = false;
#if defined(__wasm_simd128__)
  v128_t v20 = wasm_i8x16_splat(0x20);
  v128_t vq = wasm_i8x16_splat('"');
  v128_t vbs = wasm_i8x16_splat('\\');
#elif defined(__SSE2__)
  __m128i v1f = _mm_set1_epi8(0x1f);
  __m128i v0 = _mm_setzero_si128();
  __m128i vq = _mm_set1_epi8('"');
  __m128i vbs = _mm_set1_epi8('\\');
#endif
  while (i < len) {
#if defined(__AVX2__)
    if (len - i >= 32u) {
      __m256i v1f256 = _mm256_set1_epi8(0x1f);
      __m256i v0256 = _mm256_setzero_si256();
      __m256i vq256 = _mm256_set1_epi8('"');
      __m256i vbs256 = _mm256_set1_epi8('\\');
      while (i + 32u <= len) {
        __m256i v = _mm256_loadu_si256((const __m256i*)(ptr + i));
        __m256i ctrl = _mm256_cmpeq_epi8(_mm256_subs_epu8(v, v1f256), v0256);
        __m256i bad = _mm256_or_si256(ctrl, _mm256_or_si256(_mm256_cmpeq_epi8(v, vq256), _mm256_cmpeq_epi8(v, vbs256)));
        uint32_t m = (uint32_t)_mm256_movemask_epi8(bad);
        if (m != 0u) { i += (uint32_t)__builtin_ctz(m); break; }
        i += 32u;
      }
    }
#endif
#if defined(__wasm_simd128__)
    while (i + 16u <= len) {
      v128_t v = wasm_v128_load(ptr + i);
      v128_t bad = wasm_v128_or(wasm_u8x16_lt(v, v20), wasm_v128_or(wasm_i8x16_eq(v, vq), wasm_i8x16_eq(v, vbs)));
      uint32_t m = (uint32_t)wasm_i8x16_bitmask(bad);
      if (m != 0u) { i += (uint32_t)__builtin_ctz(m); break; }
      i += 16u;
    }
#elif defined(__SSE2__)
    while (i + 16u <= len) {
      __m128i v = _mm_loadu_si128((const __m128i*)(ptr + i));
      __m128i ctrl = _mm_cmpeq_epi8(_mm_subs_epu8(v, v1f), v0);
      __m128i bad = _mm_or_si128(ctrl, _mm_or_si128(_mm_cmpeq_epi8(v, vq), _mm_cmpeq_epi8(v, vbs)));
      uint32_t m = (uint32_t)_mm_movemask_epi8(bad);
      if (m != 0u) { i += (uint32_t)__builtin_ctz(m); break; }
      i += 16u;
    }
#endif
    if (i >= len) break;
    unsigned char uc = (unsigned char)ptr[i];
    if (__builtin_expect(uc >= 0x20 && uc != '"' && uc != '\\', 1)) { i++; continue; }
    if (!opened) { sb_push_char(sb, '"'); opened = true; }
    if (i > start) sb_append(sb, ptr + start, i - start);
    if (uc == '"') sb_append(sb, "\\\"", 2);
    else if (uc == '\\') sb_append(sb, "\\\\", 2);
    else if (uc == '\n') sb_append(sb, "\\n", 2);
    else if (uc == '\r') sb_append(sb, "\\r", 2);
    else if (uc == '\t') sb_append(sb, "\\t", 2);
    else if (uc == '\b') sb_append(sb, "\\b", 2);
    else if (uc == '\f') sb_append(sb, "\\f", 2);
    else {
      static const char hex[] = "0123456789abcdef";
      char esc[6] = { '\\', 'u', '0', '0', hex[uc >> 4], hex[uc & 15] };
      sb_append(sb, esc, 6);
    }
    i++;
    start = i;
  }
  if (__builtin_expect(!opened, 1)) {
    sb_reserve(sb, (size_t)len + 2u);
    char* out = sb->buf + sb->len;
    out[0] = '"';
    if (len > 0) memcpy(out + 1, ptr, len);
    out[len + 1] = '"';
    sb->len += (size_t)len + 2u;
    sb->buf[sb->len] = '\0';
    return;
  }
  if (len > start) sb_append(sb, ptr + start, len - start);
  sb_push_char(sb, '"');
}

static void sb_append_json(VerinStrBuf* sb, VerinVal v) {
  if (verin_is_null(v)) {
    sb_append(sb, "null", 4);
  } else if (v == VERIN_TRUE) {
    sb_append(sb, "true", 4);
  } else if (v == VERIN_FALSE) {
    sb_append(sb, "false", 5);
  } else if (verin_is_num(v)) {
    double d;
    memcpy(&d, &v, sizeof(d));
    if (__builtin_expect(isfinite(d) && d >= -9007199254740991.0 && d <= 9007199254740991.0, 1)) {
      int64_t iv = (int64_t)d;
      if (__builtin_expect((double)iv == d, 1)) {
        sb_append_i64(sb, iv);
        return;
      }
    }
    char tmp[64];
    int n = snprintf(tmp, sizeof(tmp), "%.15g", d);
    if (n > 0) sb_append(sb, tmp, (size_t)n);
  } else if (verin_is_str(v)) {
    VerinStr* s = verin_as_str(v);
    sb_append_json_str(sb, s->ptr, s->len);
  } else if (verin_is_list_v(v)) {
    VerinList* l = verin_as_list(v);
    uint32_t ln = l->len;
    sb_reserve(sb, (size_t)ln * 2u + 2u);
    sb->buf[sb->len++] = '[';
    for (uint32_t i = 0; i < ln; i++) {
      if (i > 0) sb_push_char(sb, ',');
      VerinVal it = l->items[i];
      if (__builtin_expect(verin_is_num(it), 1)) {
        double d;
        memcpy(&d, &it, sizeof(d));
        if (__builtin_expect(isfinite(d) && d >= -9007199254740991.0 && d <= 9007199254740991.0, 1)) {
          int64_t iv = (int64_t)d;
          if (__builtin_expect((double)iv == d, 1)) {
            sb_append_i64(sb, iv);
            continue;
          }
        }
      }
      sb_append_json(sb, it);
    }
    sb_push_char(sb, ']');
  } else if (verin_is_rec_v(v)) {
    VerinRec* r = verin_as_rec(v);
    if (r->flags & VERIN_REC_MAP) {
      extern void verin_map_append_json_fwd(VerinStrBuf* sb, VerinVal v);
      verin_map_append_json_fwd(sb, v);
      return;
    }
    sb_push_char(sb, '{');
    bool first = true;
    for (uint32_t i = 0; i < r->cap; i++) {
      if (r->entries[i].state == 1) {
        if (!first) sb_push_char(sb, ',');
        first = false;
        VerinStr* ks = r->entries[i].key;
        sb_append_json_str(sb, ks->ptr, ks->len);
        sb_push_char(sb, ':');
        sb_append_json(sb, r->entries[i].val);
      }
    }
    sb_push_char(sb, '}');
  } else if (verin_is_struct_v(v)) {
    VerinStruct* st = verin_as_struct(v);
    const VerinStructDesc* d = st->desc;
    sb_push_char(sb, '{');
    for (uint32_t i = 0; i < d->nfields; i++) {
      if (i > 0) sb_push_char(sb, ',');
      const VerinStr* ks = d->field_names[i];
      sb_append_json_str(sb, ks->ptr, ks->len);
      sb_push_char(sb, ':');
      sb_append_json(sb, st->fields[i]);
    }
    sb_push_char(sb, '}');
  } else if (verin_is_tbuf_v(v)) {
    VerinTypedBuf* tb = verin_as_tbuf(v);
    if (tb->flags & VERIN_TBUF_BITSET) {
      sb_push_char(sb, '[');
      uint32_t nw = (tb->len + 63u) >> 6;
      const uint64_t* w = (const uint64_t*)tb->data;
      bool first = true;
      for (uint32_t i = 0; i < nw; i++) {
        uint64_t word = w[i];
        while (word != 0) {
          int bit = __builtin_ctzll(word);
          uint32_t idx = (i << 6) + (uint32_t)bit;
          if (idx < tb->len) {
            if (!first) sb_push_char(sb, ',');
            first = false;
            sb_append_i64(sb, (int64_t)idx);
          }
          word &= word - 1ULL;
        }
      }
      sb_push_char(sb, ']');
      return;
    }
    uint32_t n = tb->len;
    if (tb->elem_kind == VERIN_ELEM_U8) {
      if (__builtin_expect(!verin_small_int_inited, 0)) verin_init_small_ints();
      sb_reserve(sb, (size_t)n * 4u + 8u);
      char* out = sb->buf + sb->len;
      *out++ = '[';
      if (n > 0) {
        const uint8_t* d = (const uint8_t*)tb->data;
        const VerinU8Comma* e0 = &verin_u8_comma_lut[d[0]];
        memcpy(out, e0->s + 1, 3);
        out += e0->n - 1u;
        for (uint32_t i = 1; i < n; i++) {
          const VerinU8Comma* e = &verin_u8_comma_lut[d[i]];
          memcpy(out, e->s, 4);
          out += e->n;
        }
      }
      *out++ = ']';
      *out = '\0';
      sb->len = (size_t)(out - sb->buf);
    } else if (tb->elem_kind == VERIN_ELEM_I32) {
      sb_reserve(sb, (size_t)n * 12u + 4u);
      char* out = sb->buf + sb->len;
      *out++ = '[';
      if (n > 0) {
        const int32_t* d = (const int32_t*)tb->data;
        out = verin_fmt_i32_to(out, d[0]);
        for (uint32_t i = 1; i < n; i++) {
          *out++ = ',';
          out = verin_fmt_i32_to(out, d[i]);
        }
      }
      *out++ = ']';
      *out = '\0';
      sb->len = (size_t)(out - sb->buf);
    } else if (tb->elem_kind == VERIN_ELEM_U32) {
      sb_reserve(sb, (size_t)n * 11u + 4u);
      char* out = sb->buf + sb->len;
      *out++ = '[';
      if (n > 0) {
        const uint32_t* d = (const uint32_t*)tb->data;
        out = verin_fmt_u32_to(out, d[0]);
        for (uint32_t i = 1; i < n; i++) {
          *out++ = ',';
          out = verin_fmt_u32_to(out, d[i]);
        }
      }
      *out++ = ']';
      *out = '\0';
      sb->len = (size_t)(out - sb->buf);
    } else if (tb->elem_kind == VERIN_ELEM_F64) {
      sb_reserve(sb, (size_t)n * 8u + 4u);
      sb->buf[sb->len++] = '[';
      const double* d = (const double*)tb->data;
      for (uint32_t i = 0; i < n; i++) {
        sb_reserve(sb, 36);
        if (i > 0) sb->buf[sb->len++] = ',';
        double dv = d[i];
        if (__builtin_expect(isfinite(dv) && dv >= -9007199254740991.0 && dv <= 9007199254740991.0, 1)) {
          int64_t iv = (int64_t)dv;
          if ((double)iv == dv) {
            char* start = sb->buf + sb->len;
            char* end = verin_fmt_i64_to(start, iv);
            sb->len += (size_t)(end - start);
            continue;
          }
        }
        int wn = snprintf(sb->buf + sb->len, 32, "%.15g", dv);
        if (wn > 0) sb->len += (size_t)wn;
      }
      sb_push_char(sb, ']');
    } else {
      sb_push_char(sb, '[');
      for (uint32_t i = 0; i < n; i++) {
        if (i > 0) sb_push_char(sb, ',');
        sb_append_json(sb, verin_tbuf_get_i32(NULL, v, (int32_t)i));
      }
      sb_push_char(sb, ']');
    }
  }
}

VerinVal verin_json_encode(VerinRtHeader* h, VerinVal v) {
  char stack[1024];
  VerinStrBuf sb = { stack, 0, sizeof(stack), false };
  sb_append_json(&sb, v);
  VerinStr* out = verin_str_copy_arena(h, sb.buf, (uint32_t)sb.len);
  if (sb.on_heap) free(sb.buf);
  return verin_tag_ptr(VERIN_TAG_STR, out);
}

/* ===================== Lists ===================== */

VerinVal verin_list_new(VerinRtHeader* h) {
  size_t list_sz = (sizeof(VerinList) + 7u) & ~7u;
  uint8_t* mem = (uint8_t*)verin_arena_alloc(&h->arena, list_sz + sizeof(VerinVal) * 8u);
  VerinList* l = (VerinList*)mem;
  l->rc = 1;
  l->len = 0;
  l->cap = 8;
  l->flags = VERIN_STR_ARENA;
  l->items = (VerinVal*)(mem + list_sz);
  return verin_tag_ptr(VERIN_TAG_LIST, l);
}

static __attribute__((noinline, cold)) void verin_list_grow(VerinRtHeader* h, VerinList* l) {
  uint32_t ncap = l->cap ? l->cap * 2u : 8u;
  VerinVal* nitems = (l->flags & VERIN_STR_ARENA)
                      ? (VerinVal*)verin_arena_alloc(&h->arena, sizeof(VerinVal) * ncap)
                      : (VerinVal*)malloc(sizeof(VerinVal) * ncap);
  if (!nitems) abort();
  if (l->len > 0) memcpy(nitems, l->items, sizeof(VerinVal) * l->len);
  if (!(l->flags & VERIN_STR_ARENA)) free(l->items);
  l->items = nitems;
  l->cap = ncap;
}

VerinVal verin_list_push(VerinRtHeader* h, VerinVal lv, VerinVal item) {
  VerinList* l = verin_as_list(lv);
  if (__builtin_expect(l->len >= l->cap, 0)) {
    verin_list_grow(h, l);
  }
  if (__builtin_expect(item < VERIN_TAG_STR, 1)) {
    l->items[l->len++] = item;
    return lv;
  }
  VerinVal stored = (l->flags & VERIN_STR_ARENA) ? item : verin_promote(h, item);
  l->items[l->len++] = stored;
  if (verin_is_list_v(stored) && (verin_as_list(stored)->flags & VERIN_STR_ARENA)) verin_as_list(stored)->rc++;
  else if (verin_is_rec_v(stored) && (verin_as_rec(stored)->flags & VERIN_STR_ARENA)) verin_as_rec(stored)->rc++;
  else verin_freeze_builder(stored);
  return lv;
}

static __attribute__((noinline, cold)) VerinVal verin_list_append_local_slow(VerinRtHeader* h, VerinVal lv, VerinVal item) {
  if (verin_is_list_v(lv)) {
    VerinList* l = verin_as_list(lv);
    if (l->rc == 1 && (l->flags & VERIN_STR_ARENA)) {
      return verin_list_push(h, lv, item);
    }
    VerinVal nl = verin_list_new(h);
    VerinList* dl = verin_as_list(nl);
    uint32_t need = l->len + 1u;
    if (need > dl->cap) {
      uint32_t ncap = 8u;
      while (ncap < need) ncap *= 2u;
      dl->items = (VerinVal*)verin_arena_alloc(&h->arena, sizeof(VerinVal) * ncap);
      dl->cap = ncap;
    }
    if (l->len > 0) memcpy(dl->items, l->items, sizeof(VerinVal) * l->len);
    dl->len = l->len;
    return verin_list_push(h, nl, item);
  }
  VerinVal nl = verin_list_new(h);
  return verin_list_push(h, nl, item);
}

VerinVal verin_list_append_local(VerinRtHeader* h, VerinVal lv, VerinVal item) {
  if (__builtin_expect(verin_is_list_v(lv), 1)) {
    VerinList* l = verin_as_list(lv);
    if (__builtin_expect(l->rc == 1 && (l->flags & VERIN_STR_ARENA) != 0 && l->len < l->cap, 1)) {
      l->items[l->len++] = item;
      if (item >= VERIN_TAG_STR) {
        if (__builtin_expect(verin_is_str(item), 1)) {
          VerinStr* s = verin_as_str(item);
          if (__builtin_expect((s->flags & VERIN_STR_BUILDER) != 0, 0)) s->rc++;
        } else if (__builtin_expect(verin_is_list_v(item), 0)) {
          VerinList* il = verin_as_list(item);
          if (il->flags & VERIN_STR_ARENA) il->rc++;
        } else if (__builtin_expect(verin_is_rec_v(item), 0)) {
          VerinRec* ir = verin_as_rec(item);
          if (ir->flags & VERIN_STR_ARENA) ir->rc++;
        }
      }
      return lv;
    }
  }
  return verin_list_append_local_slow(h, lv, item);
}

static __attribute__((noinline, cold)) VerinVal verin_list_pop_local_slow(VerinRtHeader* h, VerinVal lv) {
  if (verin_is_list_v(lv)) {
    VerinList* l = verin_as_list(lv);
    uint32_t nlen = l->len > 0 ? l->len - 1u : 0u;
    VerinVal nl = verin_list_new(h);
    VerinList* dl = verin_as_list(nl);
    if (nlen > dl->cap) {
      uint32_t ncap = 8u;
      while (ncap < nlen) ncap *= 2u;
      dl->items = (VerinVal*)verin_arena_alloc(&h->arena, sizeof(VerinVal) * ncap);
      dl->cap = ncap;
    }
    if (nlen > 0) memcpy(dl->items, l->items, sizeof(VerinVal) * nlen);
    dl->len = nlen;
    return nl;
  }
  return verin_str_slice3(h, lv, 0, (int32_t)verin_val_len(lv) - 1);
}

VerinVal verin_list_pop_local(VerinRtHeader* h, VerinVal lv) {
  if (__builtin_expect(verin_is_list_v(lv), 1)) {
    VerinList* l = verin_as_list(lv);
    if (__builtin_expect(l->rc == 1 && (l->flags & VERIN_STR_ARENA) != 0, 1)) {
      if (l->len > 0) l->len--;
      return lv;
    }
  }
  return verin_list_pop_local_slow(h, lv);
}

VerinVal verin_list_extend(VerinRtHeader* h, VerinVal lv, VerinVal src) {
  if (!verin_is_list_v(src)) return lv;
  VerinList* s = verin_as_list(src);
  for (uint32_t i = 0; i < s->len; i++) verin_list_push(h, lv, s->items[i]);
  return lv;
}

VerinVal verin_list_slice(VerinRtHeader* h, VerinVal lv, int32_t start) {
  if (!verin_is_list_v(lv)) return verin_list_new(h);
  VerinList* l = verin_as_list(lv);
  int32_t end = (int32_t)l->len;
  clamp_slice((int32_t)l->len, &start, &end);
  VerinVal out = verin_list_new(h);
  for (int32_t i = start; i < end; i++) verin_list_push(h, out, l->items[i]);
  return out;
}

int32_t verin_is_list(VerinVal v) {
  return (verin_is_list_v(v) || verin_is_tbuf_v(v)) ? 1 : 0;
}

int32_t verin_iter_len(VerinVal v) {
  if (verin_is_list_v(v)) return (int32_t)verin_as_list(v)->len;
  if (verin_is_tbuf_v(v)) return (int32_t)verin_as_tbuf(v)->len;
  return 0;
}

VerinVal verin_iter_get(VerinVal v, int32_t idx) {
  if (verin_is_tbuf_v(v)) return verin_tbuf_get_i32(NULL, v, idx);
  if (!verin_is_list_v(v)) return VERIN_NULL;
  VerinList* l = verin_as_list(v);
  if (idx < 0 || (uint32_t)idx >= l->len) return VERIN_NULL;
  return l->items[idx];
}

VerinVal verin_list_join(VerinRtHeader* h, VerinVal lv, VerinVal sep_v) {
  if (!verin_is_list_v(lv)) return verin_to_str(h, lv);
  VerinList* l = verin_as_list(lv);
  if (l->len == 0) return verin_str_lit(h, "", 0);
  VerinStr* sep = verin_val_to_sstr(h, sep_v);
  uint32_t n = l->len;
  VerinStr* stack_parts[64];
  VerinStr** parts = n <= 64u ? stack_parts : (VerinStr**)verin_arena_alloc(&h->arena, sizeof(VerinStr*) * (size_t)n);
  uint32_t total = sep->len * (n - 1u);
  uint32_t ascii_flag = sep->flags & VERIN_STR_ASCII;
  for (uint32_t i = 0; i < n; i++) {
    VerinStr* ps = verin_val_to_sstr(h, l->items[i]);
    parts[i] = ps;
    total += ps->len;
    ascii_flag &= ps->flags;
  }
  uint8_t* mem = (uint8_t*)verin_arena_alloc(&h->arena, sizeof(VerinStr) + (size_t)total + 1u);
  VerinStr* out = (VerinStr*)mem;
  char* buf = (char*)(mem + sizeof(VerinStr));
  char* dst = buf;
  if (sep->len == 1u) {
    char sc = sep->ptr[0];
    for (uint32_t i = 0; i < n; i++) {
      if (i > 0) *dst++ = sc;
      uint32_t pl = parts[i]->len;
      if (pl > 0) { memcpy(dst, parts[i]->ptr, pl); dst += pl; }
    }
  } else if (sep->len == 0u) {
    for (uint32_t i = 0; i < n; i++) {
      uint32_t pl = parts[i]->len;
      if (pl > 0) { memcpy(dst, parts[i]->ptr, pl); dst += pl; }
    }
  } else {
    for (uint32_t i = 0; i < n; i++) {
      if (i > 0) { memcpy(dst, sep->ptr, sep->len); dst += sep->len; }
      uint32_t pl = parts[i]->len;
      if (pl > 0) { memcpy(dst, parts[i]->ptr, pl); dst += pl; }
    }
  }
  *dst = '\0';
  out->rc = 1;
  out->len = total;
  out->flags = ascii_flag | VERIN_STR_ARENA;
  out->hash = 0;
  out->ptr = buf;
  return verin_tag_ptr(VERIN_TAG_STR, out);
}

VerinVal verin_list_reverse(VerinRtHeader* h, VerinVal v) {
  if (verin_is_list_v(v)) {
    VerinList* l = verin_as_list(v);
    uint32_t n = l->len;
    uint32_t cap = n > 8u ? n : 8u;
    size_t list_sz = (sizeof(VerinList) + 7u) & ~7u;
    uint8_t* mem = (uint8_t*)verin_arena_alloc(&h->arena, list_sz + sizeof(VerinVal) * (size_t)cap);
    VerinList* o = (VerinList*)mem;
    o->rc = 1;
    o->len = n;
    o->cap = cap;
    o->flags = VERIN_STR_ARENA;
    o->items = (VerinVal*)(mem + list_sz);
    const VerinVal* src = l->items;
    VerinVal* dst = o->items;
    uint32_t i = 0;
#if defined(__AVX2__)
    for (; i + 4u <= n; i += 4u) {
      __m256i x = _mm256_loadu_si256((const __m256i*)(src + (n - i - 4u)));
      _mm256_storeu_si256((__m256i*)(dst + i), _mm256_permute4x64_epi64(x, 0x1B));
    }
#elif defined(__SSE2__)
    for (; i + 2u <= n; i += 2u) {
      __m128i x = _mm_loadu_si128((const __m128i*)(src + (n - i - 2u)));
      _mm_storeu_si128((__m128i*)(dst + i), _mm_shuffle_epi32(x, 0x4E));
    }
#elif defined(__wasm_simd128__)
    for (; i + 2u <= n; i += 2u) {
      v128_t x = wasm_v128_load(src + (n - i - 2u));
      wasm_v128_store(dst + i, wasm_i64x2_shuffle(x, x, 1, 0));
    }
#endif
    for (; i < n; i++) dst[i] = src[n - 1u - i];
    return verin_tag_ptr(VERIN_TAG_LIST, o);
  }
  if (verin_is_tbuf_v(v)) {
    VerinTypedBuf* tb = verin_as_tbuf(v);
    uint32_t n = tb->len;
    uint8_t es = tb->elem_size;
    uint32_t cap = n > 8u ? n : 8u;
    VerinTypedBuf* o = (VerinTypedBuf*)verin_arena_alloc(&h->arena, sizeof(VerinTypedBuf));
    o->rc = 1;
    o->len = n;
    o->cap = cap;
    o->flags = VERIN_STR_ARENA;
    o->elem_kind = tb->elem_kind;
    o->elem_size = es;
    o->_pad = 0;
    size_t total_bytes = (size_t)cap * (size_t)es;
    o->data = (uint8_t*)verin_arena_alloc_aligned(&h->arena, total_bytes + VERIN_SIMD_GUARD, VERIN_SIMD_ALIGN);
    memset(o->data + (size_t)n * (size_t)es, 0, (total_bytes - (size_t)n * (size_t)es) + VERIN_SIMD_GUARD);
    VerinVal outv = verin_tag_ptr(VERIN_TAG_TBUF, o);
    const uint8_t* src = tb->data;
    uint8_t* dst = o->data;
    uint32_t i = 0;
    if (es == 1u) {
#if defined(__AVX2__)
      const __m256i rev16 = _mm256_setr_epi8(
        15,14,13,12,11,10,9,8,7,6,5,4,3,2,1,0,
        15,14,13,12,11,10,9,8,7,6,5,4,3,2,1,0);
      for (; i + 32u <= n; i += 32u) {
        __m256i x = _mm256_loadu_si256((const __m256i*)(src + (n - i - 32u)));
        __m256i r = _mm256_shuffle_epi8(x, rev16);
        _mm256_storeu_si256((__m256i*)(dst + i), _mm256_permute2x128_si256(r, r, 0x01));
      }
#elif defined(__SSSE3__)
      const __m128i rev16 = _mm_setr_epi8(15,14,13,12,11,10,9,8,7,6,5,4,3,2,1,0);
      for (; i + 16u <= n; i += 16u) {
        __m128i x = _mm_loadu_si128((const __m128i*)(src + (n - i - 16u)));
        _mm_storeu_si128((__m128i*)(dst + i), _mm_shuffle_epi8(x, rev16));
      }
#elif defined(__wasm_simd128__)
      const v128_t rev16 = wasm_i8x16_const(15,14,13,12,11,10,9,8,7,6,5,4,3,2,1,0);
      for (; i + 16u <= n; i += 16u) {
        v128_t x = wasm_v128_load(src + (n - i - 16u));
        wasm_v128_store(dst + i, wasm_i8x16_swizzle(x, rev16));
      }
#endif
      for (; i < n; i++) dst[i] = src[n - 1u - i];
    } else if (es == 4u) {
      const uint32_t* s32 = (const uint32_t*)src;
      uint32_t* d32 = (uint32_t*)dst;
#if defined(__AVX2__)
      for (; i + 8u <= n; i += 8u) {
        __m256i x = _mm256_loadu_si256((const __m256i*)(s32 + (n - i - 8u)));
        __m256i r = _mm256_shuffle_epi32(x, 0x1B);
        _mm256_storeu_si256((__m256i*)(d32 + i), _mm256_permute2x128_si256(r, r, 0x01));
      }
#elif defined(__SSE2__)
      for (; i + 4u <= n; i += 4u) {
        __m128i x = _mm_loadu_si128((const __m128i*)(s32 + (n - i - 4u)));
        _mm_storeu_si128((__m128i*)(d32 + i), _mm_shuffle_epi32(x, 0x1B));
      }
#elif defined(__wasm_simd128__)
      for (; i + 4u <= n; i += 4u) {
        v128_t x = wasm_v128_load(s32 + (n - i - 4u));
        wasm_v128_store(d32 + i, wasm_i32x4_shuffle(x, x, 3, 2, 1, 0));
      }
#endif
      for (; i < n; i++) d32[i] = s32[n - 1u - i];
    } else if (es == 8u) {
      const uint64_t* s64 = (const uint64_t*)src;
      uint64_t* d64 = (uint64_t*)dst;
#if defined(__AVX2__)
      for (; i + 4u <= n; i += 4u) {
        __m256i x = _mm256_loadu_si256((const __m256i*)(s64 + (n - i - 4u)));
        _mm256_storeu_si256((__m256i*)(d64 + i), _mm256_permute4x64_epi64(x, 0x1B));
      }
#elif defined(__SSE2__)
      for (; i + 2u <= n; i += 2u) {
        __m128i x = _mm_loadu_si128((const __m128i*)(s64 + (n - i - 2u)));
        _mm_storeu_si128((__m128i*)(d64 + i), _mm_shuffle_epi32(x, 0x4E));
      }
#elif defined(__wasm_simd128__)
      for (; i + 2u <= n; i += 2u) {
        v128_t x = wasm_v128_load(s64 + (n - i - 2u));
        wasm_v128_store(d64 + i, wasm_i64x2_shuffle(x, x, 1, 0));
      }
#endif
      for (; i < n; i++) d64[i] = s64[n - 1u - i];
    } else {
      const uint16_t* s16 = (const uint16_t*)src;
      uint16_t* d16 = (uint16_t*)dst;
      for (; i < n; i++) d16[i] = s16[n - 1u - i];
    }
    return outv;
  }
  VerinStr* s = verin_val_to_sstr(h, v);
  uint32_t n = s->len;
  char* buf = (char*)verin_arena_alloc(&h->arena, (size_t)n + 1u);
  const char* src = s->ptr;
  uint32_t i = 0;
#if defined(__AVX2__)
  const __m256i rev16 = _mm256_setr_epi8(
    15,14,13,12,11,10,9,8,7,6,5,4,3,2,1,0,
    15,14,13,12,11,10,9,8,7,6,5,4,3,2,1,0);
  for (; i + 32u <= n; i += 32u) {
    __m256i x = _mm256_loadu_si256((const __m256i*)(src + (n - i - 32u)));
    __m256i r = _mm256_shuffle_epi8(x, rev16);
    _mm256_storeu_si256((__m256i*)(buf + i), _mm256_permute2x128_si256(r, r, 0x01));
  }
#elif defined(__SSSE3__)
  const __m128i rev16 = _mm_setr_epi8(15,14,13,12,11,10,9,8,7,6,5,4,3,2,1,0);
  for (; i + 16u <= n; i += 16u) {
    __m128i x = _mm_loadu_si128((const __m128i*)(src + (n - i - 16u)));
    _mm_storeu_si128((__m128i*)(buf + i), _mm_shuffle_epi8(x, rev16));
  }
#elif defined(__wasm_simd128__)
  const v128_t rev16 = wasm_i8x16_const(15,14,13,12,11,10,9,8,7,6,5,4,3,2,1,0);
  for (; i + 16u <= n; i += 16u) {
    v128_t x = wasm_v128_load(src + (n - i - 16u));
    wasm_v128_store(buf + i, wasm_i8x16_swizzle(x, rev16));
  }
#endif
  for (; i < n; i++) buf[i] = src[n - 1u - i];
  buf[n] = '\0';
  VerinStr* ns = verin_str_alloc_arena(h, buf, n, s->flags & VERIN_STR_ASCII);
  ns->hash = 0;
  return verin_tag_ptr(VERIN_TAG_STR, ns);
}

/* ===================== Open-Addressed CoW Records ===================== */

static bool is_proto_key(const char* k, uint32_t len) {
  return (len == 9 && memcmp(k, "__proto__", 9) == 0) ||
         (len == 11 && memcmp(k, "constructor", 11) == 0) ||
         (len == 9 && memcmp(k, "prototype", 9) == 0);
}

static VerinRec* verin_rec_alloc_arena(VerinRtHeader* h, uint32_t cap) {
  VerinRec* r = (VerinRec*)verin_arena_alloc(&h->arena, sizeof(VerinRec));
  r->rc = 1;
  r->len = 0;
  r->used = 0;
  r->cap = cap;
  r->flags = VERIN_STR_ARENA;
  r->entries = (VerinRecEntry*)verin_arena_alloc(&h->arena, sizeof(VerinRecEntry) * cap);
  memset(r->entries, 0, sizeof(VerinRecEntry) * cap);
  return r;
}

static void verin_rec_rehash(VerinRtHeader* h, VerinRec* r, uint32_t ncap) {
  VerinRecEntry* nent = (r->flags & VERIN_STR_ARENA)
                         ? (VerinRecEntry*)verin_arena_alloc(&h->arena, sizeof(VerinRecEntry) * ncap)
                         : (VerinRecEntry*)calloc(ncap, sizeof(VerinRecEntry));
  if (r->flags & VERIN_STR_ARENA) memset(nent, 0, sizeof(VerinRecEntry) * ncap);
  uint32_t mask = ncap - 1u;
  uint32_t limit = (r->flags & VERIN_REC_FLAT) ? r->len : r->cap;
  for (uint32_t i = 0; i < limit; i++) {
    if (r->entries[i].state == 1) {
      uint32_t kh = verin_str_hash(r->entries[i].key);
      r->entries[i].hash = kh;
      uint32_t slot = kh & mask;
      while (nent[slot].state == 1) slot = (slot + 1u) & mask;
      nent[slot] = r->entries[i];
    }
  }
  if (!(r->flags & (VERIN_STR_ARENA | VERIN_REC_INLINE))) free(r->entries);
  r->entries = nent;
  r->cap = ncap;
  r->used = r->len;
  r->flags &= ~(VERIN_REC_FLAT | VERIN_REC_INLINE);
}

static void verin_rec_put_inplace(VerinRtHeader* h, VerinRec* r, VerinStr* key, VerinVal val) {
  if (__builtin_expect((key->flags & VERIN_STR_BUILDER) != 0, 0)) key->rc++;
  verin_freeze_builder(val);
  if (__builtin_expect((r->flags & VERIN_REC_FLAT) != 0, 0)) {
    verin_rec_rehash(h, r, r->cap < 8u ? 8u : r->cap * 2u);
  }
  if ((r->used + 1u) * 10u >= r->cap * 7u) {
    uint32_t ncap = (r->len * 2u >= r->cap) ? r->cap * 2u : r->cap;
    verin_rec_rehash(h, r, ncap);
  }
  uint32_t kh = verin_str_hash(key);
  uint32_t mask = r->cap - 1u;
  uint32_t slot = kh & mask;
  int32_t tomb = -1;
  while (true) {
    VerinRecEntry* e = &r->entries[slot];
    if (e->state == 0) {
      uint32_t dst = tomb >= 0 ? (uint32_t)tomb : slot;
      r->entries[dst].key = key;
      r->entries[dst].val = val;
      r->entries[dst].hash = kh;
      r->entries[dst].state = 1;
      r->len++;
      if (tomb < 0) r->used++;
      return;
    }
    if (e->state == 2) {
      if (tomb < 0) tomb = (int32_t)slot;
    } else if (e->key == key || (e->hash == kh && verin_str_eq(e->key, key))) {
      e->val = val;
      return;
    }
    slot = (slot + 1u) & mask;
  }
}

static VerinRecEntry* verin_rec_find(VerinRec* r, const char* k, uint32_t klen, uint32_t kh) {
  if (r->len == 0) return NULL;
  if (r->flags & VERIN_REC_FLAT) {
    for (uint32_t i = 0; i < r->len; i++) {
      VerinRecEntry* e = &r->entries[i];
      if (e->state == 1 && e->key->len == klen && (klen == 0 || memcmp(e->key->ptr, k, klen) == 0)) {
        return e;
      }
    }
    return NULL;
  }
  uint32_t mask = r->cap - 1u;
  uint32_t slot = kh & mask;
  while (true) {
    VerinRecEntry* e = &r->entries[slot];
    if (e->state == 0) return NULL;
    if (e->state == 1 && e->hash == kh && e->key->len == klen && (klen == 0 || memcmp(e->key->ptr, k, klen) == 0)) {
      return e;
    }
    slot = (slot + 1u) & mask;
  }
}

static inline VerinRecEntry* verin_rec_find_sstr(VerinRec* r, VerinStr* key) {
  if (r->len == 0) return NULL;
  if (r->flags & VERIN_REC_FLAT) {
    for (uint32_t i = 0; i < r->len; i++) {
      VerinRecEntry* e = &r->entries[i];
      if (e->key == key) return e;
    }
    for (uint32_t i = 0; i < r->len; i++) {
      VerinRecEntry* e = &r->entries[i];
      if (e->state == 1 && verin_str_eq(e->key, key)) return e;
    }
    return NULL;
  }
  uint32_t kh = verin_str_hash(key);
  uint32_t mask = r->cap - 1u;
  uint32_t slot = kh & mask;
  while (true) {
    VerinRecEntry* e = &r->entries[slot];
    if (e->state == 0) return NULL;
    if (e->state == 1 && (e->key == key || (e->hash == kh && verin_str_eq(e->key, key)))) {
      return e;
    }
    slot = (slot + 1u) & mask;
  }
}

VerinVal verin_rec_make2(VerinRtHeader* h, VerinStr* k0, VerinVal v0, VerinStr* k1, VerinVal v1) {
  uint8_t* raw = (uint8_t*)verin_arena_alloc(&h->arena, sizeof(VerinRec) + sizeof(VerinRecEntry) * 2u);
  VerinRec* r = (VerinRec*)raw;
  VerinRecEntry* e = (VerinRecEntry*)(r + 1);
  r->rc = 1;
  r->len = 2;
  r->used = 2;
  r->cap = 2;
  r->flags = VERIN_STR_ARENA | VERIN_REC_FLAT | VERIN_REC_INLINE;
  r->entries = e;
  verin_freeze_builder(v0); verin_freeze_builder(v1);
  e[0] = (VerinRecEntry){ k0, v0, k0->hash, 1 };
  e[1] = (VerinRecEntry){ k1, v1, k1->hash, 1 };
  return verin_tag_ptr(VERIN_TAG_REC, r);
}

VerinVal verin_rec_make3(VerinRtHeader* h, VerinStr* k0, VerinVal v0, VerinStr* k1, VerinVal v1, VerinStr* k2, VerinVal v2) {
  uint8_t* raw = (uint8_t*)verin_arena_alloc(&h->arena, sizeof(VerinRec) + sizeof(VerinRecEntry) * 3u);
  VerinRec* r = (VerinRec*)raw;
  VerinRecEntry* e = (VerinRecEntry*)(r + 1);
  r->rc = 1;
  r->len = 3;
  r->used = 3;
  r->cap = 3;
  r->flags = VERIN_STR_ARENA | VERIN_REC_FLAT | VERIN_REC_INLINE;
  r->entries = e;
  verin_freeze_builder(v0); verin_freeze_builder(v1); verin_freeze_builder(v2);
  e[0] = (VerinRecEntry){ k0, v0, k0->hash, 1 };
  e[1] = (VerinRecEntry){ k1, v1, k1->hash, 1 };
  e[2] = (VerinRecEntry){ k2, v2, k2->hash, 1 };
  return verin_tag_ptr(VERIN_TAG_REC, r);
}

VerinVal verin_rec_make4(VerinRtHeader* h, VerinStr* k0, VerinVal v0, VerinStr* k1, VerinVal v1, VerinStr* k2, VerinVal v2, VerinStr* k3, VerinVal v3) {
  uint8_t* raw = (uint8_t*)verin_arena_alloc(&h->arena, sizeof(VerinRec) + sizeof(VerinRecEntry) * 4u);
  VerinRec* r = (VerinRec*)raw;
  VerinRecEntry* e = (VerinRecEntry*)(r + 1);
  r->rc = 1;
  r->len = 4;
  r->used = 4;
  r->cap = 4;
  r->flags = VERIN_STR_ARENA | VERIN_REC_FLAT | VERIN_REC_INLINE;
  r->entries = e;
  verin_freeze_builder(v0); verin_freeze_builder(v1); verin_freeze_builder(v2); verin_freeze_builder(v3);
  e[0] = (VerinRecEntry){ k0, v0, k0->hash, 1 };
  e[1] = (VerinRecEntry){ k1, v1, k1->hash, 1 };
  e[2] = (VerinRecEntry){ k2, v2, k2->hash, 1 };
  e[3] = (VerinRecEntry){ k3, v3, k3->hash, 1 };
  return verin_tag_ptr(VERIN_TAG_REC, r);
}

VerinVal verin_rec_new_cap(VerinRtHeader* h, uint32_t cap) {
  return verin_tag_ptr(VERIN_TAG_REC, verin_rec_alloc_arena(h, cap));
}

VerinVal verin_rec_new(VerinRtHeader* h) {
  return verin_tag_ptr(VERIN_TAG_REC, verin_rec_alloc_arena(h, 8));
}

static VerinRec* verin_struct_to_rec_arena(VerinRtHeader* h, VerinVal sv) {
  VerinStruct* st = verin_as_struct(sv);
  uint32_t nf = st->desc->nfields;
  uint32_t cap = 8u;
  while (cap < nf * 2u) cap <<= 1u;
  VerinRec* dst = verin_rec_alloc_arena(h, cap);
  for (uint32_t i = 0; i < nf; i++) {
    verin_rec_put_inplace(h, dst, (VerinStr*)st->desc->field_names[i], st->fields[i]);
  }
  return dst;
}

VerinVal verin_rec_set_sstr(VerinRtHeader* h, VerinVal rv, VerinStr* ks, VerinVal val) {
  if (verin_is_struct_v(rv)) {
    VerinRec* dst = verin_struct_to_rec_arena(h, rv);
    verin_rec_put_inplace(h, dst, ks, val);
    return verin_tag_ptr(VERIN_TAG_REC, dst);
  }
  verin_rec_put_inplace(h, verin_as_rec(rv), ks, val);
  return rv;
}

VerinVal verin_rec_set_lit(VerinRtHeader* h, VerinVal rv, const char* k, uint32_t klen, VerinVal val) {
  VerinRec* r = verin_as_rec(rv);
  VerinStr* ks = verin_str_alloc_arena(h, k, klen, is_all_ascii(k, klen) ? VERIN_STR_ASCII : 0u);
  verin_rec_put_inplace(h, r, ks, val);
  return rv;
}

static VerinRec* verin_rec_clone_arena(VerinRtHeader* h, VerinRec* src) {
  if (src && (src->flags & VERIN_REC_FLAT)) {
    VerinRec* dst = verin_rec_alloc_arena(h, 8u);
    for (uint32_t i = 0; i < src->len; i++) {
      if (src->entries[i].state == 1) verin_rec_put_inplace(h, dst, src->entries[i].key, src->entries[i].val);
    }
    return dst;
  }
  VerinRec* dst = verin_rec_alloc_arena(h, src ? src->cap : 8u);
  if (src) {
    dst->len = src->len;
    dst->used = src->used;
    memcpy(dst->entries, src->entries, sizeof(VerinRecEntry) * src->cap);
  }
  return dst;
}

static VerinVal verin_map_get_fwd(VerinRtHeader* h, VerinVal mv, VerinVal kv);
static VerinVal verin_map_set_fwd(VerinRtHeader* h, VerinVal mv, VerinVal kv, VerinVal val);
static int32_t verin_map_del_fwd(VerinRtHeader* h, VerinVal mv, VerinVal kv);
static int32_t verin_map_has_fwd(VerinRtHeader* h, VerinVal mv, VerinVal kv);
static VerinVal verin_map_keys_fwd(VerinRtHeader* h, VerinVal mv);

VerinVal verin_rec_set_dyn(VerinRtHeader* h, VerinVal rv, VerinVal kv, VerinVal val) {
  if (verin_is_rec_v(rv) && (verin_as_rec(rv)->flags & VERIN_REC_MAP)) {
    return verin_map_set_fwd(h, rv, kv, val);
  }
  VerinStr* key = verin_val_to_sstr(h, kv);
  if (verin_is_struct_v(rv)) {
    VerinRec* dst = verin_struct_to_rec_arena(h, rv);
    if (!is_proto_key(key->ptr, key->len)) verin_rec_put_inplace(h, dst, key, val);
    return verin_tag_ptr(VERIN_TAG_REC, dst);
  }
  VerinRec* src = verin_is_rec_v(rv) ? verin_as_rec(rv) : NULL;
  if (is_proto_key(key->ptr, key->len)) {
    return verin_tag_ptr(VERIN_TAG_REC, verin_rec_clone_arena(h, src));
  }
  /* Copy-on-Write: mutate in place if uniquely owned in step arena! */
  VerinRec* dst = (src && src->rc == 1 && (src->flags & VERIN_STR_ARENA)) ? src : verin_rec_clone_arena(h, src);
  verin_rec_put_inplace(h, dst, key, val);
  return verin_tag_ptr(VERIN_TAG_REC, dst);
}

VerinVal verin_index_set_dyn(VerinRtHeader* h, VerinVal obj, VerinVal kv, int32_t op, VerinVal val) {
  if (verin_is_tbuf_v(obj)) {
    int32_t idx = verin_unbox_i32(kv);
    if (op == 0) verin_tbuf_set_i32(h, obj, idx, val);
    else verin_tbuf_add_i32(h, obj, idx, op, val);
    return obj;
  }
  if (verin_is_list_v(obj)) {
    VerinList* src = verin_as_list(obj);
    int32_t idx = verin_unbox_i32(kv);
    if (idx < 0) idx += (int32_t)src->len;
    if (idx < 0 || (uint32_t)idx >= src->len) return obj;
    VerinList* dst = src;
    if (!(src->rc == 1 && (src->flags & VERIN_STR_ARENA))) {
      VerinVal nl = verin_list_new(h);
      dst = verin_as_list(nl);
      if (src->len > dst->cap) {
        uint32_t ncap = 8u;
        while (ncap < src->len) ncap *= 2u;
        dst->items = (VerinVal*)verin_arena_alloc(&h->arena, sizeof(VerinVal) * ncap);
        dst->cap = ncap;
      }
      if (src->len > 0) memcpy(dst->items, src->items, sizeof(VerinVal) * src->len);
      dst->len = src->len;
    }
    VerinVal nextVal = val;
    if (op != 0) {
      VerinVal cur = dst->items[idx];
      double c = verin_is_num(cur) ? verin_unbox_f64(cur) : 0.0;
      double r = verin_unbox_f64(val);
      nextVal = verin_box_f64(op == 1 ? (c + r) : (c - r));
    }
    dst->items[idx] = nextVal;
    return verin_tag_ptr(VERIN_TAG_LIST, dst);
  }
  VerinVal nextVal = val;
  if (op != 0) {
    VerinVal cur = verin_get_index(h, obj, kv);
    double c = verin_is_num(cur) ? verin_unbox_f64(cur) : 0.0;
    double r = verin_unbox_f64(val);
    nextVal = verin_box_f64(op == 1 ? (c + r) : (c - r));
  }
  return verin_rec_set_dyn(h, obj, kv, nextVal);
}

VerinVal verin_rec_del_dyn(VerinRtHeader* h, VerinVal rv, VerinVal kv) {
  if (verin_is_rec_v(rv) && (verin_as_rec(rv)->flags & VERIN_REC_MAP)) {
    return verin_map_del_fwd(h, rv, kv) ? VERIN_TRUE : VERIN_FALSE;
  }
  VerinStr* key = verin_val_to_sstr(h, kv);
  VerinRec* dst;
  if (verin_is_struct_v(rv)) {
    dst = verin_struct_to_rec_arena(h, rv);
  } else {
    VerinRec* src = verin_is_rec_v(rv) ? verin_as_rec(rv) : NULL;
    dst = (src && src->rc == 1 && (src->flags & VERIN_STR_ARENA) && !(src->flags & VERIN_REC_FLAT))
              ? src
              : verin_rec_clone_arena(h, src);
  }
  VerinRecEntry* e = verin_rec_find(dst, key->ptr, key->len, verin_str_hash(key));
  if (e) {
    e->state = 2;
    dst->len--;
  }
  return verin_tag_ptr(VERIN_TAG_REC, dst);
}

/* ===================== Contiguous Typed Arrays & Cursor ===================== */

static inline uint8_t verin_elem_size_for(int32_t kind) {
  switch (kind) {
    case VERIN_ELEM_U8: case VERIN_ELEM_I8: case VERIN_ELEM_BOOL: return 1;
    case VERIN_ELEM_U16: case VERIN_ELEM_I16: return 2;
    case VERIN_ELEM_U32: case VERIN_ELEM_I32: case VERIN_ELEM_F32: return 4;
    default: return 8;
  }
}

static inline VerinVal verin_tbuf_read_elem(const VerinTypedBuf* tb, uint32_t idx) {
  const uint8_t* p = tb->data + (size_t)idx * (size_t)tb->elem_size;
  switch (tb->elem_kind) {
    case VERIN_ELEM_U8:   return verin_box_f64((double)(*p));
    case VERIN_ELEM_I8:   return verin_box_f64((double)(*(const int8_t*)p));
    case VERIN_ELEM_U16:  { uint16_t x; memcpy(&x, p, 2); return verin_box_f64((double)x); }
    case VERIN_ELEM_I16:  { int16_t x; memcpy(&x, p, 2); return verin_box_f64((double)x); }
    case VERIN_ELEM_U32:  { uint32_t x; memcpy(&x, p, 4); return verin_box_f64((double)x); }
    case VERIN_ELEM_I32:  { int32_t x; memcpy(&x, p, 4); return verin_box_f64((double)x); }
    case VERIN_ELEM_U64:  { uint64_t x; memcpy(&x, p, 8); return verin_box_f64((double)x); }
    case VERIN_ELEM_I64:  { int64_t x; memcpy(&x, p, 8); return verin_box_f64((double)x); }
    case VERIN_ELEM_F32:  { float x; memcpy(&x, p, 4); return verin_box_f64((double)x); }
    case VERIN_ELEM_F64:  { double x; memcpy(&x, p, 8); return verin_box_f64(x); }
    case VERIN_ELEM_BOOL: return (*p) ? VERIN_TRUE : VERIN_FALSE;
    default:           { VerinVal x; memcpy(&x, p, 8); return x; }
  }
}

static inline double verin_tbuf_read_f64(const VerinTypedBuf* tb, uint32_t idx) {
  const uint8_t* p = tb->data + (size_t)idx * (size_t)tb->elem_size;
  switch (tb->elem_kind) {
    case VERIN_ELEM_U8:   return (double)(*p);
    case VERIN_ELEM_I8:   return (double)(*(const int8_t*)p);
    case VERIN_ELEM_U16:  { uint16_t x; memcpy(&x, p, 2); return (double)x; }
    case VERIN_ELEM_I16:  { int16_t x; memcpy(&x, p, 2); return (double)x; }
    case VERIN_ELEM_U32:  { uint32_t x; memcpy(&x, p, 4); return (double)x; }
    case VERIN_ELEM_I32:  { int32_t x; memcpy(&x, p, 4); return (double)x; }
    case VERIN_ELEM_U64:  { uint64_t x; memcpy(&x, p, 8); return (double)x; }
    case VERIN_ELEM_I64:  { int64_t x; memcpy(&x, p, 8); return (double)x; }
    case VERIN_ELEM_F32:  { float x; memcpy(&x, p, 4); return (double)x; }
    case VERIN_ELEM_F64:  { double x; memcpy(&x, p, 8); return x; }
    case VERIN_ELEM_BOOL: return (*p) ? 1.0 : 0.0;
    default:           { VerinVal x; memcpy(&x, p, 8); return verin_unbox_f64(x); }
  }
}

static inline void verin_tbuf_write_elem(VerinTypedBuf* tb, uint32_t idx, VerinVal val) {
  uint8_t* p = tb->data + (size_t)idx * (size_t)tb->elem_size;
  switch (tb->elem_kind) {
    case VERIN_ELEM_U8:   *p = (uint8_t)((int64_t)verin_unbox_f64(val) & 0xff); break;
    case VERIN_ELEM_I8:   *(int8_t*)p = (int8_t)((int64_t)verin_unbox_f64(val)); break;
    case VERIN_ELEM_U16:  { uint16_t x = (uint16_t)((int64_t)verin_unbox_f64(val) & 0xffff); memcpy(p, &x, 2); break; }
    case VERIN_ELEM_I16:  { int16_t x = (int16_t)((int64_t)verin_unbox_f64(val)); memcpy(p, &x, 2); break; }
    case VERIN_ELEM_U32:  { uint32_t x = (uint32_t)((int64_t)verin_unbox_f64(val)); memcpy(p, &x, 4); break; }
    case VERIN_ELEM_I32:  { int32_t x = (int32_t)((int64_t)verin_unbox_f64(val)); memcpy(p, &x, 4); break; }
    case VERIN_ELEM_U64:  { uint64_t x = (uint64_t)verin_unbox_f64(val); memcpy(p, &x, 8); break; }
    case VERIN_ELEM_I64:  { int64_t x = (int64_t)verin_unbox_f64(val); memcpy(p, &x, 8); break; }
    case VERIN_ELEM_F32:  { float x = (float)verin_unbox_f64(val); memcpy(p, &x, 4); break; }
    case VERIN_ELEM_F64:  { double x = verin_unbox_f64(val); memcpy(p, &x, 8); break; }
    case VERIN_ELEM_BOOL: *p = verin_is_truthy(val) ? 1u : 0u; break;
    default:           memcpy(p, &val, 8); break;
  }
}

static inline void verin_tbuf_write_f64(VerinTypedBuf* tb, uint32_t idx, double d) {
  uint8_t* p = tb->data + (size_t)idx * (size_t)tb->elem_size;
  switch (tb->elem_kind) {
    case VERIN_ELEM_U8:   *p = (uint8_t)((int64_t)d & 0xff); break;
    case VERIN_ELEM_I8:   *(int8_t*)p = (int8_t)((int64_t)d); break;
    case VERIN_ELEM_U16:  { uint16_t x = (uint16_t)((int64_t)d & 0xffff); memcpy(p, &x, 2); break; }
    case VERIN_ELEM_I16:  { int16_t x = (int16_t)((int64_t)d); memcpy(p, &x, 2); break; }
    case VERIN_ELEM_U32:  { uint32_t x = (uint32_t)((int64_t)d); memcpy(p, &x, 4); break; }
    case VERIN_ELEM_I32:  { int32_t x = (int32_t)((int64_t)d); memcpy(p, &x, 4); break; }
    case VERIN_ELEM_U64:  { uint64_t x = (uint64_t)d; memcpy(p, &x, 8); break; }
    case VERIN_ELEM_I64:  { int64_t x = (int64_t)d; memcpy(p, &x, 8); break; }
    case VERIN_ELEM_F32:  { float x = (float)d; memcpy(p, &x, 4); break; }
    case VERIN_ELEM_F64:  memcpy(p, &d, 8); break;
    case VERIN_ELEM_BOOL: *p = (d != 0.0) ? 1u : 0u; break;
    default:           { VerinVal x = verin_box_f64(d); memcpy(p, &x, 8); break; }
  }
}

static void verin_tbuf_grow(VerinRtHeader* h, VerinTypedBuf* tb, uint32_t need) {
  if (tb->cap >= need && !(tb->flags & VERIN_TBUF_SLICE)) return;
  uint32_t ncap = tb->cap ? tb->cap * 2u : 16u;
  while (ncap < need) ncap *= 2u;
  size_t bytes = (size_t)ncap * (size_t)tb->elem_size;
  size_t alloc_bytes = bytes + VERIN_SIMD_GUARD;
  uint8_t* nd = (tb->flags & VERIN_STR_ARENA)
                    ? (uint8_t*)verin_arena_alloc_aligned(&h->arena, alloc_bytes, VERIN_SIMD_ALIGN)
                    : (uint8_t*)verin_simd_malloc(alloc_bytes);
  if (!nd) abort();
  size_t used_bytes = (size_t)tb->len * (size_t)tb->elem_size;
  if (used_bytes > 0 && tb->data) memcpy(nd, tb->data, used_bytes);
  memset(nd + used_bytes, 0, alloc_bytes - used_bytes);
  if (!(tb->flags & (VERIN_STR_ARENA | VERIN_TBUF_SLICE))) free(tb->data);
  tb->data = nd;
  tb->cap = ncap;
  tb->flags &= ~VERIN_TBUF_SLICE;
}

VerinVal verin_tbuf_new(VerinRtHeader* h, int32_t elem_kind, int32_t len, int32_t cap, int32_t has_fill, VerinVal fill_val) {
  if (len < 0) len = 0;
  if (cap < len) cap = len;
  if (cap < 8) cap = 8;
  uint8_t es = verin_elem_size_for(elem_kind);
  VerinTypedBuf* tb = (VerinTypedBuf*)verin_arena_alloc(&h->arena, sizeof(VerinTypedBuf));
  tb->rc = 1;
  tb->len = (uint32_t)len;
  tb->cap = (uint32_t)cap;
  tb->flags = VERIN_STR_ARENA;
  tb->elem_kind = (uint8_t)elem_kind;
  tb->elem_size = es;
  tb->_pad = 0;
  size_t bytes = (size_t)cap * (size_t)es;
  size_t alloc_bytes = bytes + VERIN_SIMD_GUARD;
  tb->data = (uint8_t*)verin_arena_alloc_aligned(&h->arena, alloc_bytes, VERIN_SIMD_ALIGN);
  size_t used_bytes = (size_t)len * (size_t)es;
  if (len > 0) {
    if (has_fill) {
      if (elem_kind == VERIN_ELEM_U8 || elem_kind == VERIN_ELEM_I8 || elem_kind == VERIN_ELEM_BOOL) {
        uint8_t bv = elem_kind == VERIN_ELEM_BOOL ? (verin_is_truthy(fill_val) ? 1u : 0u) : (uint8_t)((int64_t)verin_unbox_f64(fill_val) & 0xff);
        memset(tb->data, bv, (size_t)len);
      } else {
        for (uint32_t i = 0; i < (uint32_t)len; i++) verin_tbuf_write_elem(tb, i, fill_val);
      }
      memset(tb->data + used_bytes, 0, alloc_bytes - used_bytes);
    } else if (elem_kind == VERIN_ELEM_VAL) {
      VerinVal* vp = (VerinVal*)tb->data;
      for (uint32_t i = 0; i < (uint32_t)len; i++) vp[i] = VERIN_NULL;
      memset(tb->data + used_bytes, 0, alloc_bytes - used_bytes);
    } else {
      memset(tb->data, 0, alloc_bytes);
    }
  } else {
    memset(tb->data, 0, alloc_bytes);
  }
  return verin_tag_ptr(VERIN_TAG_TBUF, tb);
}

VerinVal verin_tbuf_from_str(VerinRtHeader* h, VerinVal sv) {
  if (verin_is_tbuf_v(sv)) return sv;
  if (verin_is_str(sv)) {
    VerinStr* s = verin_as_str(sv);
    VerinVal out = verin_tbuf_new(h, VERIN_ELEM_U8, (int32_t)s->len, (int32_t)(s->len > 8 ? s->len : 8), 0, VERIN_NULL);
    if (s->len > 0) memcpy(verin_as_tbuf(out)->data, s->ptr, s->len);
    return out;
  }
  if (verin_is_num(sv)) {
    return verin_tbuf_new(h, VERIN_ELEM_U8, verin_unbox_i32(sv), verin_unbox_i32(sv), 0, VERIN_NULL);
  }
  return verin_tbuf_new(h, VERIN_ELEM_U8, 0, 16, 0, VERIN_NULL);
}

VerinVal verin_tbuf_get_i32(VerinRtHeader* h, VerinVal tv, int32_t idx) {
  if (__builtin_expect(verin_is_tbuf_v(tv), 1)) {
    VerinTypedBuf* tb = verin_as_tbuf(tv);
    if (__builtin_expect(idx < 0, 0)) idx += (int32_t)tb->len;
    if (__builtin_expect((uint32_t)idx >= tb->len, 0)) return VERIN_NULL;
    return verin_tbuf_read_elem(tb, (uint32_t)idx);
  }
  return h ? verin_get_index_i32(h, tv, idx) : VERIN_NULL;
}

double verin_tbuf_get_f64(VerinVal tv, int32_t idx) {
  if (__builtin_expect(verin_is_tbuf_v(tv), 1)) {
    VerinTypedBuf* tb = verin_as_tbuf(tv);
    if (__builtin_expect(idx < 0, 0)) idx += (int32_t)tb->len;
    if (__builtin_expect((uint32_t)idx >= tb->len, 0)) return 0.0;
    return verin_tbuf_read_f64(tb, (uint32_t)idx);
  }
  if (verin_is_list_v(tv)) {
    VerinList* l = verin_as_list(tv);
    if (idx < 0) idx += (int32_t)l->len;
    if ((uint32_t)idx >= l->len) return 0.0;
    return verin_unbox_f64(l->items[idx]);
  }
  return 0.0;
}

void verin_tbuf_set_i32(VerinRtHeader* h, VerinVal tv, int32_t idx, VerinVal val) {
  (void)h;
  if (__builtin_expect(verin_is_tbuf_v(tv), 1)) {
    VerinTypedBuf* tb = verin_as_tbuf(tv);
    if (__builtin_expect(idx < 0, 0)) idx += (int32_t)tb->len;
    if (__builtin_expect((uint32_t)idx < tb->len, 1)) verin_tbuf_write_elem(tb, (uint32_t)idx, val);
    return;
  }
  if (verin_is_list_v(tv)) {
    VerinList* l = verin_as_list(tv);
    if (idx < 0) idx += (int32_t)l->len;
    if ((uint32_t)idx < l->len) l->items[idx] = val;
  }
}

void verin_tbuf_set_f64(VerinVal tv, int32_t idx, double val) {
  if (__builtin_expect(verin_is_tbuf_v(tv), 1)) {
    VerinTypedBuf* tb = verin_as_tbuf(tv);
    if (__builtin_expect(idx < 0, 0)) idx += (int32_t)tb->len;
    if (__builtin_expect((uint32_t)idx < tb->len, 1)) verin_tbuf_write_f64(tb, (uint32_t)idx, val);
    return;
  }
  if (verin_is_list_v(tv)) {
    VerinList* l = verin_as_list(tv);
    if (idx < 0) idx += (int32_t)l->len;
    if ((uint32_t)idx < l->len) l->items[idx] = verin_box_f64(val);
  }
}

void verin_tbuf_add_i32(VerinRtHeader* h, VerinVal tv, int32_t idx, int32_t op, VerinVal val) {
  VerinVal cur = verin_tbuf_get_i32(h, tv, idx);
  double nxt = (op == 1) ? (verin_unbox_f64(cur) + verin_unbox_f64(val)) : (verin_unbox_f64(cur) - verin_unbox_f64(val));
  verin_tbuf_set_f64(tv, idx, nxt);
}

VerinVal verin_tbuf_push(VerinRtHeader* h, VerinVal tv, VerinVal val) {
  if (__builtin_expect(verin_is_tbuf_v(tv), 1)) {
    VerinTypedBuf* tb = verin_as_tbuf(tv);
    if (tb->elem_kind == VERIN_ELEM_U8 && verin_is_str(val)) {
      VerinStr* s = verin_as_str(val);
      verin_tbuf_grow(h, tb, tb->len + s->len);
      if (s->len > 0) memcpy(tb->data + tb->len, s->ptr, s->len);
      tb->len += s->len;
      return tv;
    }
    if (tb->elem_kind == VERIN_ELEM_U8 && verin_is_tbuf_v(val) && verin_as_tbuf(val)->elem_kind == VERIN_ELEM_U8) {
      VerinTypedBuf* src = verin_as_tbuf(val);
      verin_tbuf_grow(h, tb, tb->len + src->len);
      if (src->len > 0) memcpy(tb->data + tb->len, src->data, src->len);
      tb->len += src->len;
      return tv;
    }
    if (tb->elem_kind == VERIN_ELEM_U8 && (tb->flags & VERIN_STR_BUILDER)) {
      VerinStr* s = verin_val_to_sstr(h, val);
      verin_tbuf_grow(h, tb, tb->len + s->len);
      if (s->len > 0) memcpy(tb->data + tb->len, s->ptr, s->len);
      tb->len += s->len;
      return tv;
    }
    if (__builtin_expect(tb->len >= tb->cap || (tb->flags & VERIN_TBUF_SLICE), 0)) {
      verin_tbuf_grow(h, tb, tb->len + 1u);
    }
    verin_tbuf_write_elem(tb, tb->len++, val);
    return tv;
  }
  if (verin_is_list_v(tv)) {
    if (verin_as_list(tv)->flags & VERIN_STR_BUILDER) return verin_str_builder_push(h, tv, val);
    return verin_list_push(h, tv, val);
  }
  return tv;
}

VerinVal verin_tbuf_push_byte(VerinRtHeader* h, VerinVal tv, int32_t b) {
  if (verin_is_tbuf_v(tv)) {
    VerinTypedBuf* tb = verin_as_tbuf(tv);
    if (__builtin_expect(tb->len >= tb->cap || (tb->flags & VERIN_TBUF_SLICE), 0)) {
      verin_tbuf_grow(h, tb, tb->len + 1u);
    }
    tb->data[tb->len++] = (uint8_t)(b & 0xff);
    return tv;
  }
  return verin_str_builder_push_byte(h, tv, b);
}

/* mode: 0=u16be, 1=u16le, 2=u32be, 3=u32le, 4=u64be, 5=u64le, 6=u24be, 7=u24le */
VerinVal verin_tbuf_push_endian(VerinRtHeader* h, VerinVal tv, int32_t mode, double val) {
  if (!verin_is_tbuf_v(tv)) return tv;
  VerinTypedBuf* tb = verin_as_tbuf(tv);
  uint32_t nb = (mode <= 1) ? 2u : (mode <= 3) ? 4u : (mode <= 5) ? 8u : 3u;
  verin_tbuf_grow(h, tb, tb->len + nb);
  uint8_t* p = tb->data + tb->len;
  uint64_t u = (uint64_t)(int64_t)val;
  if (mode == 0) { p[0] = (uint8_t)(u >> 8); p[1] = (uint8_t)u; }
  else if (mode == 1) { p[0] = (uint8_t)u; p[1] = (uint8_t)(u >> 8); }
  else if (mode == 2) { p[0] = (uint8_t)(u >> 24); p[1] = (uint8_t)(u >> 16); p[2] = (uint8_t)(u >> 8); p[3] = (uint8_t)u; }
  else if (mode == 3) { p[0] = (uint8_t)u; p[1] = (uint8_t)(u >> 8); p[2] = (uint8_t)(u >> 16); p[3] = (uint8_t)(u >> 24); }
  else if (mode == 4) { for (int i = 0; i < 8; i++) p[i] = (uint8_t)(u >> ((7 - i) * 8)); }
  else if (mode == 5) { for (int i = 0; i < 8; i++) p[i] = (uint8_t)(u >> (i * 8)); }
  else if (mode == 6) { p[0] = (uint8_t)(u >> 16); p[1] = (uint8_t)(u >> 8); p[2] = (uint8_t)u; }
  else { p[0] = (uint8_t)u; p[1] = (uint8_t)(u >> 8); p[2] = (uint8_t)(u >> 16); }
  tb->len += nb;
  return tv;
}

double verin_bytes_read_endian(VerinVal tv, int32_t mode, int32_t off) {
  const uint8_t* base = NULL;
  uint32_t len = 0;
  if (verin_is_tbuf_v(tv)) {
    VerinTypedBuf* tb = verin_as_tbuf(tv);
    base = tb->data;
    len = tb->len * tb->elem_size;
  } else if (verin_is_str(tv)) {
    VerinStr* s = verin_as_str(tv);
    base = (const uint8_t*)s->ptr;
    len = s->len;
  } else return 0.0;
  uint32_t nb = (mode <= 1) ? 2u : (mode <= 3) ? 4u : (mode <= 5) ? 8u : 3u;
  if (off < 0 || (uint32_t)off + nb > len) return 0.0;
  const uint8_t* p = base + (uint32_t)off;
  if (mode == 0) return (double)(((uint32_t)p[0] << 8) | (uint32_t)p[1]);
  if (mode == 1) return (double)(((uint32_t)p[1] << 8) | (uint32_t)p[0]);
  if (mode == 2) return (double)(((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) | ((uint32_t)p[2] << 8) | (uint32_t)p[3]);
  if (mode == 3) return (double)(((uint32_t)p[3] << 24) | ((uint32_t)p[2] << 16) | ((uint32_t)p[1] << 8) | (uint32_t)p[0]);
  if (mode == 6) return (double)(((uint32_t)p[0] << 16) | ((uint32_t)p[1] << 8) | (uint32_t)p[2]);
  if (mode == 7) return (double)(((uint32_t)p[2] << 16) | ((uint32_t)p[1] << 8) | (uint32_t)p[0]);
  uint64_t u = 0;
  if (mode == 4) { for (int i = 0; i < 8; i++) u = (u << 8) | (uint64_t)p[i]; }
  else { for (int i = 7; i >= 0; i--) u = (u << 8) | (uint64_t)p[i]; }
  return (double)u;
}

static void verin_defer_push(VerinRtHeader* h, VerinVal old);

VerinVal verin_tbuf_pop(VerinRtHeader* h, VerinVal tv) {
  (void)h;
  if (verin_is_tbuf_v(tv)) {
    VerinTypedBuf* tb = verin_as_tbuf(tv);
    if (tb->len == 0) return VERIN_NULL;
    tb->len--;
    VerinVal out = verin_tbuf_read_elem(tb, tb->len);
    if (!(tb->flags & (VERIN_TBUF_SLICE | VERIN_STR_STATIC))) {
      memset(tb->data + (size_t)tb->len * (size_t)tb->elem_size, 0, (size_t)tb->elem_size);
    }
    return out;
  }
  if (verin_is_list_v(tv)) {
    VerinList* l = verin_as_list(tv);
    if (l->len == 0) return VERIN_NULL;
    VerinVal popped = l->items[--l->len];
    if (!(l->flags & VERIN_STR_ARENA) && popped >= VERIN_TAG_STR) {
      verin_defer_push(h, popped);
    }
    return popped;
  }
  return VERIN_NULL;
}

void verin_tbuf_swap(VerinVal tv, int32_t i, int32_t j) {
  if (verin_is_tbuf_v(tv)) {
    VerinTypedBuf* tb = verin_as_tbuf(tv);
    if (i < 0) i += (int32_t)tb->len;
    if (j < 0) j += (int32_t)tb->len;
    if ((uint32_t)i >= tb->len || (uint32_t)j >= tb->len || i == j) return;
    uint8_t tmp[8];
    uint8_t* pi = tb->data + (size_t)i * (size_t)tb->elem_size;
    uint8_t* pj = tb->data + (size_t)j * (size_t)tb->elem_size;
    memcpy(tmp, pi, tb->elem_size);
    memcpy(pi, pj, tb->elem_size);
    memcpy(pj, tmp, tb->elem_size);
  } else if (verin_is_list_v(tv)) {
    VerinList* l = verin_as_list(tv);
    if (i < 0) i += (int32_t)l->len;
    if (j < 0) j += (int32_t)l->len;
    if ((uint32_t)i >= l->len || (uint32_t)j >= l->len || i == j) return;
    VerinVal tmp = l->items[i];
    l->items[i] = l->items[j];
    l->items[j] = tmp;
  }
}

void verin_tbuf_fill(VerinRtHeader* h, VerinVal tv, VerinVal val) {
  (void)h;
  if (verin_is_tbuf_v(tv)) {
    VerinTypedBuf* tb = verin_as_tbuf(tv);
    uint32_t n = tb->len;
    if (n == 0u) return;
    double d = verin_unbox_f64(val);
    switch (tb->elem_kind) {
      case VERIN_ELEM_U8:
        memset(tb->data, (uint8_t)((int64_t)d & 0xff), n);
        return;
      case VERIN_ELEM_I8:
        memset(tb->data, (int8_t)(int64_t)d, n);
        return;
      case VERIN_ELEM_I32:
      case VERIN_ELEM_U32:
      case VERIN_ELEM_F32: {
        uint32_t w;
        if (tb->elem_kind == VERIN_ELEM_F32) {
          float f = (float)d;
          memcpy(&w, &f, 4);
        } else if (tb->elem_kind == VERIN_ELEM_I32) {
          int32_t iv = (int32_t)(int64_t)d;
          memcpy(&w, &iv, 4);
        } else {
          w = (uint32_t)(int64_t)d;
        }
        uint32_t* dp = (uint32_t*)tb->data;
        uint32_t i = 0;
#if defined(__wasm_simd128__)
        v128_t vw = wasm_i32x4_splat((int32_t)w);
        for (; i + 4u <= n; i += 4u) wasm_v128_store(dp + i, vw);
#elif defined(__AVX2__)
        __m256i vw = _mm256_set1_epi32((int)w);
        for (; i + 8u <= n; i += 8u) _mm256_storeu_si256((__m256i*)(dp + i), vw);
#elif defined(__SSE2__)
        __m128i vw = _mm_set1_epi32((int)w);
        for (; i + 4u <= n; i += 4u) _mm_storeu_si128((__m128i*)(dp + i), vw);
#endif
        for (; i < n; i++) dp[i] = w;
        return;
      }
      case VERIN_ELEM_F64:
      case VERIN_ELEM_I64:
      case VERIN_ELEM_U64: {
        uint64_t w;
        if (tb->elem_kind == VERIN_ELEM_F64) {
          memcpy(&w, &d, 8);
        } else if (tb->elem_kind == VERIN_ELEM_I64) {
          int64_t iv = (int64_t)d;
          memcpy(&w, &iv, 8);
        } else {
          w = (uint64_t)(int64_t)d;
        }
        uint64_t* dp = (uint64_t*)tb->data;
        uint32_t i = 0;
#if defined(__wasm_simd128__)
        v128_t vw = wasm_i64x2_splat((int64_t)w);
        for (; i + 2u <= n; i += 2u) wasm_v128_store(dp + i, vw);
#elif defined(__AVX2__)
        __m256i vw = _mm256_set1_epi64x((long long)w);
        for (; i + 4u <= n; i += 4u) _mm256_storeu_si256((__m256i*)(dp + i), vw);
#elif defined(__SSE2__)
        __m128i vw = _mm_set1_epi64x((long long)w);
        for (; i + 2u <= n; i += 2u) _mm_storeu_si128((__m128i*)(dp + i), vw);
#endif
        for (; i < n; i++) dp[i] = w;
        return;
      }
      default:
        for (uint32_t i = 0; i < n; i++) verin_tbuf_write_elem(tb, i, val);
        return;
    }
  } else if (verin_is_list_v(tv)) {
    VerinList* l = verin_as_list(tv);
    for (uint32_t i = 0; i < l->len; i++) l->items[i] = val;
  }
}

VerinVal verin_tbuf_extend(VerinRtHeader* h, VerinVal tv, VerinVal src) {
  if (!verin_is_tbuf_v(tv)) return verin_list_extend(h, tv, src);
  VerinTypedBuf* tb = verin_as_tbuf(tv);
  if (verin_is_tbuf_v(src)) {
    VerinTypedBuf* sb = verin_as_tbuf(src);
    verin_tbuf_grow(h, tb, tb->len + sb->len);
    if (tb->elem_kind == sb->elem_kind) {
      if (sb->len > 0) memcpy(tb->data + (size_t)tb->len * tb->elem_size, sb->data, (size_t)sb->len * tb->elem_size);
      tb->len += sb->len;
    } else {
      for (uint32_t i = 0; i < sb->len; i++) verin_tbuf_write_elem(tb, tb->len++, verin_tbuf_read_elem(sb, i));
    }
    return tv;
  }
  if (verin_is_list_v(src)) {
    VerinList* l = verin_as_list(src);
    verin_tbuf_grow(h, tb, tb->len + l->len);
    for (uint32_t i = 0; i < l->len; i++) verin_tbuf_write_elem(tb, tb->len++, l->items[i]);
    return tv;
  }
  if (tb->elem_kind == VERIN_ELEM_U8 && verin_is_str(src)) {
    VerinStr* s = verin_as_str(src);
    verin_tbuf_grow(h, tb, tb->len + s->len);
    if (s->len > 0) memcpy(tb->data + tb->len, s->ptr, s->len);
    tb->len += s->len;
  }
  return tv;
}

VerinVal verin_tbuf_consume(VerinRtHeader* h, VerinVal tv, int32_t n) {
  (void)h;
  if (!verin_is_tbuf_v(tv) || n <= 0) return tv;
  VerinTypedBuf* tb = verin_as_tbuf(tv);
  uint32_t un = (uint32_t)n;
  if (un >= tb->len) {
    tb->len = 0;
    return tv;
  }
  if (tb->flags & (VERIN_TBUF_SLICE | VERIN_STR_STATIC)) {
    tb->data += (size_t)un * (size_t)tb->elem_size;
    tb->len -= un;
    if (tb->cap >= un) tb->cap -= un;
    return tv;
  }
  uint32_t rem = tb->len - un;
  memmove(tb->data, tb->data + (size_t)un * (size_t)tb->elem_size, (size_t)rem * (size_t)tb->elem_size);
  memset(tb->data + (size_t)rem * (size_t)tb->elem_size, 0, (size_t)un * (size_t)tb->elem_size);
  tb->len = rem;
  return tv;
}

VerinVal verin_tbuf_slice(VerinRtHeader* h, VerinVal tv, int32_t lo, int32_t hi) {
  if (verin_is_tbuf_v(tv)) {
    VerinTypedBuf* src = verin_as_tbuf(tv);
    int32_t n = (int32_t)src->len;
    clamp_slice(n, &lo, &hi);
    VerinTypedBuf* sl = (VerinTypedBuf*)verin_arena_alloc(&h->arena, sizeof(VerinTypedBuf));
    sl->rc = 1;
    sl->len = (uint32_t)(hi - lo);
    sl->cap = (uint32_t)(hi - lo);
    sl->flags = VERIN_STR_ARENA | VERIN_TBUF_SLICE;
    sl->elem_kind = src->elem_kind;
    sl->elem_size = src->elem_size;
    sl->_pad = 0;
    sl->data = src->data + (size_t)lo * (size_t)src->elem_size;
    return verin_tag_ptr(VERIN_TAG_TBUF, sl);
  }
  return verin_str_slice3(h, tv, lo, hi);
}

VerinVal verin_tbuf_to_str(VerinRtHeader* h, VerinVal tv) {
  if (verin_is_tbuf_v(tv)) {
    VerinTypedBuf* tb = verin_as_tbuf(tv);
    return verin_tag_ptr(VERIN_TAG_STR, verin_str_copy_arena(h, (const char*)tb->data, tb->len));
  }
  return verin_str_builder_str(h, tv);
}

VerinVal verin_cursor_new(VerinRtHeader* h, VerinVal input) {
  VerinCursor* c = (VerinCursor*)verin_arena_alloc(&h->arena, sizeof(VerinCursor));
  c->pos = 0;
  c->flags = VERIN_STR_ARENA;
  if (verin_is_str(input)) {
    VerinStr* s = verin_as_str(input);
    c->base = (const uint8_t*)s->ptr;
    c->len = s->len;
  } else if (verin_is_tbuf_v(input)) {
    VerinTypedBuf* tb = verin_as_tbuf(input);
    c->base = tb->data;
    c->len = tb->len * tb->elem_size;
  } else {
    c->base = (const uint8_t*)"";
    c->len = 0;
  }
  return verin_tag_ptr(VERIN_TAG_CURSOR, c);
}

int32_t verin_cursor_remaining(VerinVal cv) {
  if (!verin_is_cursor_v(cv)) return 0;
  VerinCursor* c = verin_as_cursor(cv);
  return c->pos < c->len ? (int32_t)(c->len - c->pos) : 0;
}

int32_t verin_cursor_pos(VerinVal cv) {
  return verin_is_cursor_v(cv) ? (int32_t)verin_as_cursor(cv)->pos : 0;
}

int32_t verin_cursor_len(VerinVal cv) {
  return verin_is_cursor_v(cv) ? (int32_t)verin_as_cursor(cv)->len : 0;
}

int32_t verin_cursor_eof(VerinVal cv) {
  if (!verin_is_cursor_v(cv)) return 1;
  VerinCursor* c = verin_as_cursor(cv);
  return c->pos >= c->len ? 1 : 0;
}

int32_t verin_cursor_peek_byte(VerinVal cv) {
  if (!verin_is_cursor_v(cv)) return -1;
  VerinCursor* c = verin_as_cursor(cv);
  return c->pos < c->len ? (int32_t)c->base[c->pos] : -1;
}

int32_t verin_cursor_next_byte(VerinVal cv) {
  if (!verin_is_cursor_v(cv)) return -1;
  VerinCursor* c = verin_as_cursor(cv);
  return c->pos < c->len ? (int32_t)c->base[c->pos++] : -1;
}

int32_t verin_cursor_skip_ws(VerinVal cv) {
  if (!verin_is_cursor_v(cv)) return 0;
  VerinCursor* c = verin_as_cursor(cv);
  uint32_t start = c->pos;
  uint32_t i = start, n = c->len;
  const uint8_t* p = c->base;
#if defined(__wasm_simd128__)
  if (i + 16u <= n) {
    v128_t vsp = wasm_i8x16_splat(' '), vtb = wasm_i8x16_splat('\t');
    v128_t vcr = wasm_i8x16_splat('\r'), vlf = wasm_i8x16_splat('\n');
    while (i + 16u <= n) {
      v128_t v = wasm_v128_load(p + i);
      v128_t ws = wasm_v128_or(wasm_v128_or(wasm_i8x16_eq(v, vsp), wasm_i8x16_eq(v, vtb)),
                               wasm_v128_or(wasm_i8x16_eq(v, vcr), wasm_i8x16_eq(v, vlf)));
      uint32_t m = (uint32_t)wasm_i8x16_bitmask(ws);
      if (m != 0xffffu) { i += (uint32_t)__builtin_ctz(~m); c->pos = i; return (int32_t)(i - start); }
      i += 16u;
    }
  }
#elif defined(__AVX2__)
  if (i + 32u <= n) {
    __m256i vsp = _mm256_set1_epi8(' '), vtb = _mm256_set1_epi8('\t');
    __m256i vcr = _mm256_set1_epi8('\r'), vlf = _mm256_set1_epi8('\n');
    while (i + 32u <= n) {
      __m256i v = _mm256_loadu_si256((const __m256i*)(p + i));
      __m256i ws = _mm256_or_si256(_mm256_or_si256(_mm256_cmpeq_epi8(v, vsp), _mm256_cmpeq_epi8(v, vtb)),
                                   _mm256_or_si256(_mm256_cmpeq_epi8(v, vcr), _mm256_cmpeq_epi8(v, vlf)));
      uint32_t m = (uint32_t)_mm256_movemask_epi8(ws);
      if (m != 0xffffffffu) { i += (uint32_t)__builtin_ctz(~m); c->pos = i; return (int32_t)(i - start); }
      i += 32u;
    }
  }
#elif defined(__SSE2__)
  if (i + 16u <= n) {
    __m128i vsp = _mm_set1_epi8(' '), vtb = _mm_set1_epi8('\t');
    __m128i vcr = _mm_set1_epi8('\r'), vlf = _mm_set1_epi8('\n');
    while (i + 16u <= n) {
      __m128i v = _mm_loadu_si128((const __m128i*)(p + i));
      __m128i ws = _mm_or_si128(_mm_or_si128(_mm_cmpeq_epi8(v, vsp), _mm_cmpeq_epi8(v, vtb)),
                                _mm_or_si128(_mm_cmpeq_epi8(v, vcr), _mm_cmpeq_epi8(v, vlf)));
      uint32_t m = (uint32_t)_mm_movemask_epi8(ws);
      if (m != 0xffffu) { i += (uint32_t)__builtin_ctz(~m); c->pos = i; return (int32_t)(i - start); }
      i += 16u;
    }
  }
#endif
  while (i < n) {
    uint8_t ch = p[i];
    if (ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n') i++;
    else break;
  }
  c->pos = i;
  return (int32_t)(i - start);
}

int32_t verin_cursor_skip_until(VerinVal cv, int32_t b) {
  if (!verin_is_cursor_v(cv)) return 0;
  VerinCursor* c = verin_as_cursor(cv);
  if (c->pos >= c->len) return (int32_t)c->pos;
  const void* hit = memchr(c->base + c->pos, b & 0xff, c->len - c->pos);
  if (hit) c->pos = (uint32_t)((const uint8_t*)hit - c->base);
  else c->pos = c->len;
  return (int32_t)c->pos;
}

int32_t verin_cursor_eat(VerinVal cv, VerinVal pat) {
  if (!verin_is_cursor_v(cv)) return 0;
  VerinCursor* c = verin_as_cursor(cv);
  if (verin_is_num(pat)) {
    uint8_t b = (uint8_t)(verin_unbox_i32(pat) & 0xff);
    if (c->pos < c->len && c->base[c->pos] == b) { c->pos++; return 1; }
    return 0;
  }
  if (verin_is_str(pat)) {
    VerinStr* p = verin_as_str(pat);
    if (c->pos + p->len <= c->len && (p->len == 0 || memcmp(c->base + c->pos, p->ptr, p->len) == 0)) {
      c->pos += p->len;
      return 1;
    }
  }
  return 0;
}

VerinVal verin_cursor_take_until(VerinRtHeader* h, VerinVal cv, int32_t b) {
  if (!verin_is_cursor_v(cv)) return verin_tag_ptr(VERIN_TAG_STR, &VERIN_EMPTY_STR);
  VerinCursor* c = verin_as_cursor(cv);
  uint32_t start = c->pos;
  if (c->pos < c->len) {
    const void* hit = memchr(c->base + c->pos, b & 0xff, c->len - c->pos);
    if (hit) c->pos = (uint32_t)((const uint8_t*)hit - c->base);
    else c->pos = c->len;
  }
  uint32_t n = c->pos - start;
  if (n == 0) return verin_tag_ptr(VERIN_TAG_STR, &VERIN_EMPTY_STR);
  return verin_tag_ptr(VERIN_TAG_STR, verin_str_alloc_arena(h, (const char*)(c->base + start), n, is_all_ascii((const char*)(c->base + start), n) ? VERIN_STR_ASCII : 0u));
}

VerinVal verin_cursor_slice(VerinRtHeader* h, VerinVal cv, int32_t lo, int32_t hi) {
  if (!verin_is_cursor_v(cv)) return verin_tag_ptr(VERIN_TAG_STR, &VERIN_EMPTY_STR);
  VerinCursor* c = verin_as_cursor(cv);
  clamp_slice((int32_t)c->len, &lo, &hi);
  uint32_t n = (uint32_t)(hi - lo);
  if (n == 0) return verin_tag_ptr(VERIN_TAG_STR, &VERIN_EMPTY_STR);
  return verin_tag_ptr(VERIN_TAG_STR, verin_str_alloc_arena(h, (const char*)(c->base + lo), n, is_all_ascii((const char*)(c->base + lo), n) ? VERIN_STR_ASCII : 0u));
}

/* ===================== Nominal Packed Structs ===================== */

static inline int32_t verin_struct_find_slot_sstr(const VerinStructDesc* d, const VerinStr* key) {
  for (uint32_t i = 0; i < d->nfields; i++) {
    const VerinStr* fn = d->field_names[i];
    if (fn == key) return (int32_t)i;
    if (fn->len == key->len && (fn->len == 0 || memcmp(fn->ptr, key->ptr, fn->len) == 0)) return (int32_t)i;
  }
  return -1;
}

static inline int32_t verin_struct_find_slot_lit(const VerinStructDesc* d, const char* k, uint32_t klen) {
  for (uint32_t i = 0; i < d->nfields; i++) {
    const VerinStr* fn = d->field_names[i];
    if (fn->len == klen && (klen == 0 || memcmp(fn->ptr, k, klen) == 0)) return (int32_t)i;
  }
  return -1;
}

VerinVal verin_struct_new(VerinRtHeader* h, const VerinStructDesc* desc) {
  size_t sz = sizeof(VerinStruct) + sizeof(VerinVal) * (size_t)desc->nfields;
  VerinStruct* st = (VerinStruct*)verin_arena_alloc(&h->arena, sz);
  st->rc = 1;
  st->flags = VERIN_STR_ARENA;
  st->desc = desc;
  for (uint32_t i = 0; i < desc->nfields; i++) st->fields[i] = VERIN_NULL;
  return verin_tag_ptr(VERIN_TAG_STRUCT, st);
}

VerinVal verin_struct_clone(VerinRtHeader* h, VerinVal sv) {
  if (!verin_is_struct_v(sv)) return sv;
  VerinStruct* src = verin_as_struct(sv);
  const VerinStructDesc* desc = src->desc;
  size_t sz = sizeof(VerinStruct) + sizeof(VerinVal) * (size_t)desc->nfields;
  VerinStruct* dst = (VerinStruct*)verin_arena_alloc(&h->arena, sz);
  dst->rc = 1;
  dst->flags = VERIN_STR_ARENA;
  dst->desc = desc;
  if (desc->nfields > 0) memcpy(dst->fields, src->fields, sizeof(VerinVal) * (size_t)desc->nfields);
  return verin_tag_ptr(VERIN_TAG_STRUCT, dst);
}

VerinVal verin_struct_set_sstr(VerinRtHeader* h, VerinVal sv, VerinStr* key, VerinVal val) {
  (void)h;
  if (!verin_is_struct_v(sv)) return sv;
  VerinStruct* st = verin_as_struct(sv);
  int32_t idx = verin_struct_find_slot_sstr(st->desc, key);
  if (idx >= 0) st->fields[idx] = val;
  return sv;
}

int32_t verin_is_struct_desc(VerinVal v, const VerinStructDesc* desc) {
  if (!verin_is_struct_v(v)) return 0;
  return verin_as_struct(v)->desc == desc ? 1 : 0;
}

VerinVal verin_with_clone(VerinRtHeader* h, VerinVal base) {
  if (verin_is_struct_v(base)) return verin_struct_clone(h, base);
  if (verin_is_rec_v(base)) return verin_tag_ptr(VERIN_TAG_REC, verin_rec_clone_arena(h, verin_as_rec(base)));
  return verin_rec_new(h);
}

VerinVal verin_with_set_sstr(VerinRtHeader* h, VerinVal obj, VerinStr* key, VerinVal val) {
  if (verin_is_struct_v(obj)) return verin_struct_set_sstr(h, obj, key, val);
  return verin_rec_set_sstr(h, obj, key, val);
}

VerinVal verin_rec_merge(VerinRtHeader* h, VerinVal rv, VerinVal src_v) {
  VerinRec* dst = verin_as_rec(rv);
  if (verin_is_struct_v(src_v)) {
    VerinStruct* st = verin_as_struct(src_v);
    for (uint32_t i = 0; i < st->desc->nfields; i++) {
      verin_rec_put_inplace(h, dst, (VerinStr*)st->desc->field_names[i], st->fields[i]);
    }
    return rv;
  }
  if (!verin_is_rec_v(src_v)) return rv;
  VerinRec* src = verin_as_rec(src_v);
  for (uint32_t i = 0; i < src->cap; i++) {
    if (src->entries[i].state == 1) {
      verin_rec_put_inplace(h, dst, src->entries[i].key, src->entries[i].val);
    }
  }
  return rv;
}

int32_t verin_is_record(VerinVal v) {
  return (verin_is_rec_v(v) || verin_is_struct_v(v)) ? 1 : 0;
}

int32_t verin_has_prop_sstr(VerinVal obj, VerinStr* key) {
  if (verin_is_rec_v(obj)) return verin_rec_find_sstr(verin_as_rec(obj), key) != NULL ? 1 : 0;
  if (verin_is_struct_v(obj)) return verin_struct_find_slot_sstr(verin_as_struct(obj)->desc, key) >= 0 ? 1 : 0;
  return 0;
}

int32_t verin_has_prop_h(VerinVal obj, const char* k, uint32_t klen, uint32_t hash) {
  if (verin_is_rec_v(obj)) return verin_rec_find(verin_as_rec(obj), k, klen, hash) != NULL ? 1 : 0;
  if (verin_is_struct_v(obj)) return verin_struct_find_slot_lit(verin_as_struct(obj)->desc, k, klen) >= 0 ? 1 : 0;
  return 0;
}

int32_t verin_has_prop_lit(VerinVal obj, const char* k, uint32_t klen) {
  if (verin_is_rec_v(obj)) {
    VerinRec* r = verin_as_rec(obj);
    if (r->flags & VERIN_REC_MAP) return 0;
    return verin_rec_find(r, k, klen, fnv1a_32(k, klen)) != NULL ? 1 : 0;
  }
  if (verin_is_struct_v(obj)) return verin_struct_find_slot_lit(verin_as_struct(obj)->desc, k, klen) >= 0 ? 1 : 0;
  return 0;
}

VerinVal verin_get_prop_sstr(VerinRtHeader* h, VerinVal obj, VerinStr* key) {
  (void)h;
  if (__builtin_expect(verin_is_cursor_v(obj), 0)) {
    if (key->len == 3 && memcmp(key->ptr, "pos", 3) == 0) return verin_box_f64((double)verin_as_cursor(obj)->pos);
    if (key->len == 3 && memcmp(key->ptr, "len", 3) == 0) return verin_box_f64((double)verin_as_cursor(obj)->len);
    return VERIN_NULL;
  }
  if (verin_is_struct_v(obj)) {
    VerinStruct* st = verin_as_struct(obj);
    int32_t idx = verin_struct_find_slot_sstr(st->desc, key);
    return idx >= 0 ? st->fields[idx] : VERIN_NULL;
  }
  if (verin_is_rec_v(obj)) {
    VerinRecEntry* e = verin_rec_find_sstr(verin_as_rec(obj), key);
    return e ? e->val : VERIN_NULL;
  }
  if (key->len == 7 && memcmp(key->ptr, "byteLen", 7) == 0 && verin_is_str(obj)) {
    return verin_box_f64((double)verin_as_str(obj)->len);
  }
  if (key->len == 6 && memcmp(key->ptr, "length", 6) == 0 && (verin_is_str(obj) || verin_is_list_v(obj) || verin_is_tbuf_v(obj))) {
    return verin_box_f64((double)verin_val_len(obj));
  }
  return VERIN_NULL;
}

VerinVal verin_get_prop_h(VerinRtHeader* h, VerinVal obj, const char* k, uint32_t klen, uint32_t hash) {
  (void)h;
  if (__builtin_expect(verin_is_cursor_v(obj), 0)) {
    if (klen == 3 && memcmp(k, "pos", 3) == 0) return verin_box_f64((double)verin_as_cursor(obj)->pos);
    if (klen == 3 && memcmp(k, "len", 3) == 0) return verin_box_f64((double)verin_as_cursor(obj)->len);
    return VERIN_NULL;
  }
  if (__builtin_expect(verin_is_struct_v(obj), 0)) {
    VerinStruct* st = verin_as_struct(obj);
    int32_t idx = verin_struct_find_slot_lit(st->desc, k, klen);
    return idx >= 0 ? st->fields[idx] : VERIN_NULL;
  }
  if (__builtin_expect(verin_is_rec_v(obj), 1)) {
    VerinRecEntry* e = verin_rec_find(verin_as_rec(obj), k, klen, hash);
    return e ? e->val : VERIN_NULL;
  }
  if (klen == 7 && memcmp(k, "byteLen", 7) == 0 && verin_is_str(obj)) return verin_box_f64((double)verin_as_str(obj)->len);
  if (klen == 6 && memcmp(k, "length", 6) == 0 && (verin_is_str(obj) || verin_is_list_v(obj) || verin_is_tbuf_v(obj))) {
    return verin_box_f64((double)verin_val_len(obj));
  }
  return VERIN_NULL;
}

VerinVal verin_get_prop_lit(VerinRtHeader* h, VerinVal obj, const char* k, uint32_t klen) {
  (void)h;
  if (verin_is_null(obj)) return VERIN_NULL;
  if (klen == 3 && memcmp(k, "len", 3) == 0) return verin_box_f64((double)verin_val_len(obj));
  if (verin_is_cursor_v(obj)) {
    if (klen == 3 && memcmp(k, "pos", 3) == 0) return verin_box_f64((double)verin_as_cursor(obj)->pos);
    return VERIN_NULL;
  }
  if (klen == 7 && memcmp(k, "byteLen", 7) == 0 && verin_is_str(obj)) return verin_box_f64((double)verin_as_str(obj)->len);
  if (verin_is_struct_v(obj)) {
    VerinStruct* st = verin_as_struct(obj);
    int32_t idx = verin_struct_find_slot_lit(st->desc, k, klen);
    return idx >= 0 ? st->fields[idx] : VERIN_NULL;
  }
  if (verin_is_rec_v(obj)) {
    VerinRecEntry* e = verin_rec_find(verin_as_rec(obj), k, klen, fnv1a_32(k, klen));
    return e ? e->val : VERIN_NULL;
  }
  if (klen == 6 && memcmp(k, "length", 6) == 0 && (verin_is_str(obj) || verin_is_list_v(obj) || verin_is_tbuf_v(obj))) {
    return verin_box_f64((double)verin_val_len(obj));
  }
  return VERIN_NULL;
}

VerinVal verin_get_index_i32(VerinRtHeader* h, VerinVal obj, int32_t i) {
  if (__builtin_expect(verin_is_tbuf_v(obj), 0)) {
    return verin_tbuf_get_i32(h, obj, i);
  }
  if (__builtin_expect(verin_is_list_v(obj), 1)) {
    VerinList* l = verin_as_list(obj);
    if (__builtin_expect(i < 0, 0)) i += (int32_t)l->len;
    return __builtin_expect((uint32_t)i < l->len, 1) ? l->items[i] : VERIN_NULL;
  }
  if (verin_is_str(obj)) {
    VerinStr* s = verin_as_str(obj);
    if (i < 0) i += (int32_t)s->len;
    if (i < 0 || (uint32_t)i >= s->len) return VERIN_NULL;
    return verin_str_byte1(h, s->ptr + i, s->flags & VERIN_STR_ASCII);
  }
  if (verin_is_rec_v(obj)) {
    VerinVal kv = verin_to_str(h, verin_box_f64((double)i));
    VerinStr* key = verin_as_str(kv);
    VerinRecEntry* e = verin_rec_find(verin_as_rec(obj), key->ptr, key->len, verin_str_hash(key));
    return e ? e->val : VERIN_NULL;
  }
  return VERIN_NULL;
}

VerinVal verin_get_index(VerinRtHeader* h, VerinVal obj, VerinVal idx_v) {
  if (verin_is_tbuf_v(obj) && verin_is_num(idx_v)) {
    return verin_tbuf_get_i32(h, obj, verin_unbox_i32(idx_v));
  }
  if (verin_is_list_v(obj) && verin_is_num(idx_v)) {
    VerinList* l = verin_as_list(obj);
    int32_t i = verin_unbox_i32(idx_v);
    if (i < 0) i += (int32_t)l->len;
    return (i >= 0 && (uint32_t)i < l->len) ? l->items[i] : VERIN_NULL;
  }
  if (verin_is_str(obj) && verin_is_num(idx_v)) {
    VerinStr* s = verin_as_str(obj);
    int32_t i = verin_unbox_i32(idx_v);
    if (i < 0) i += (int32_t)s->len;
    if (i < 0 || (uint32_t)i >= s->len) return VERIN_NULL;
    return verin_str_byte1(h, s->ptr + i, s->flags & VERIN_STR_ASCII);
  }
  if (verin_is_struct_v(obj)) {
    VerinStr* key = verin_val_to_sstr(h, idx_v);
    VerinStruct* st = verin_as_struct(obj);
    int32_t idx = verin_struct_find_slot_sstr(st->desc, key);
    return idx >= 0 ? st->fields[idx] : VERIN_NULL;
  }
  if (verin_is_rec_v(obj)) {
    if (verin_as_rec(obj)->flags & VERIN_REC_MAP) return verin_map_get_fwd(h, obj, idx_v);
    VerinStr* key = verin_val_to_sstr(h, idx_v);
    VerinRecEntry* e = verin_rec_find(verin_as_rec(obj), key->ptr, key->len, verin_str_hash(key));
    return e ? e->val : VERIN_NULL;
  }
  return VERIN_NULL;
}

VerinVal verin_rec_keys(VerinRtHeader* h, VerinVal obj) {
  VerinVal out = verin_list_new(h);
  if (verin_is_struct_v(obj)) {
    VerinStruct* st = verin_as_struct(obj);
    for (uint32_t i = 0; i < st->desc->nfields; i++) {
      verin_list_push(h, out, verin_tag_ptr(VERIN_TAG_STR, st->desc->field_names[i]));
    }
    return out;
  }
  if (!verin_is_rec_v(obj)) return out;
  VerinRec* r = verin_as_rec(obj);
  if (r->flags & VERIN_REC_MAP) return verin_map_keys_fwd(h, obj);
  for (uint32_t i = 0; i < r->cap; i++) {
    if (r->entries[i].state == 1) verin_list_push(h, out, verin_tag_ptr(VERIN_TAG_STR, r->entries[i].key));
  }
  return out;
}

VerinVal verin_rec_values(VerinRtHeader* h, VerinVal obj) {
  VerinVal out = verin_list_new(h);
  if (verin_is_struct_v(obj)) {
    VerinStruct* st = verin_as_struct(obj);
    for (uint32_t i = 0; i < st->desc->nfields; i++) {
      verin_list_push(h, out, st->fields[i]);
    }
    return out;
  }
  if (!verin_is_rec_v(obj)) return out;
  VerinRec* r = verin_as_rec(obj);
  for (uint32_t i = 0; i < r->cap; i++) {
    if (r->entries[i].state == 1) verin_list_push(h, out, r->entries[i].val);
  }
  return out;
}

VerinVal verin_rec_entries(VerinRtHeader* h, VerinVal obj) {
  VerinVal out = verin_list_new(h);
  if (verin_is_struct_v(obj)) {
    VerinStruct* st = verin_as_struct(obj);
    for (uint32_t i = 0; i < st->desc->nfields; i++) {
      VerinVal ent = verin_rec_new(h);
      verin_rec_set_lit(h, ent, "key", 3, verin_tag_ptr(VERIN_TAG_STR, st->desc->field_names[i]));
      verin_rec_set_lit(h, ent, "value", 5, st->fields[i]);
      verin_list_push(h, out, ent);
    }
    return out;
  }
  if (!verin_is_rec_v(obj)) return out;
  VerinRec* r = verin_as_rec(obj);
  for (uint32_t i = 0; i < r->cap; i++) {
    if (r->entries[i].state == 1) {
      VerinVal ent = verin_rec_new(h);
      verin_rec_set_lit(h, ent, "key", 3, verin_tag_ptr(VERIN_TAG_STR, r->entries[i].key));
      verin_rec_set_lit(h, ent, "value", 5, r->entries[i].val);
      verin_list_push(h, out, ent);
    }
  }
  return out;
}

/* ===================== Durable Heap Promotion & Release ===================== */

static __attribute__((noinline, cold)) void verin_defer_grow(VerinRtHeader* h) {
  uint32_t ncap = h->defer_cap ? h->defer_cap * 2u : 16u;
  h->defer_free = (VerinVal*)realloc(h->defer_free, sizeof(VerinVal) * ncap);
  h->defer_cap = ncap;
}

static void verin_defer_push(VerinRtHeader* h, VerinVal old) {
  if (old < VERIN_TAG_STR) return;
  if (verin_is_str(old) && (verin_as_str(old)->flags & (VERIN_STR_STATIC | VERIN_STR_ARENA))) return;
  if (__builtin_expect(h->defer_len >= h->defer_cap, 0)) {
    verin_defer_grow(h);
  }
  h->defer_free[h->defer_len++] = old;
}

static inline void verin_rc_inc(uint32_t* rc, uint32_t flags) {
  if (__builtin_expect((flags & VERIN_FLAG_SHARED) != 0u, 0)) {
    __atomic_fetch_add(rc, 1u, __ATOMIC_RELAXED);
  } else {
    (*rc)++;
  }
}

static inline bool verin_rc_dec_is_zero(uint32_t* rc, uint32_t flags) {
  if (__builtin_expect((flags & VERIN_FLAG_SHARED) != 0u, 0)) {
    return __atomic_sub_fetch(rc, 1u, __ATOMIC_ACQ_REL) == 0u;
  }
  return --(*rc) == 0u;
}

static void verin_release(VerinVal v) {
  if (v < VERIN_TAG_STR) return;
  if (verin_is_str(v)) {
    VerinStr* s = verin_as_str(v);
    if (!(s->flags & (VERIN_STR_ARENA | VERIN_STR_STATIC)) && verin_rc_dec_is_zero(&s->rc, s->flags)) free(s);
  } else if (verin_is_list_v(v)) {
    VerinList* l = verin_as_list(v);
    if (!(l->flags & VERIN_STR_ARENA) && verin_rc_dec_is_zero(&l->rc, l->flags)) {
      for (uint32_t i = 0; i < l->len; i++) verin_release(l->items[i]);
      free(l->items);
      free(l);
    }
  } else if (verin_is_rec_v(v)) {
    VerinRec* r = verin_as_rec(v);
    if (!(r->flags & VERIN_STR_ARENA) && verin_rc_dec_is_zero(&r->rc, r->flags)) {
      if (r->flags & VERIN_REC_MAP) {
        extern void verin_map_free_fwd(VerinRec* r);
        verin_map_free_fwd(r);
        return;
      }
      uint32_t lim = (r->flags & VERIN_REC_FLAT) ? r->len : r->cap;
      for (uint32_t i = 0; i < lim; i++) {
        if (r->entries[i].state == 1) {
          verin_release(verin_tag_ptr(VERIN_TAG_STR, r->entries[i].key));
          verin_release(r->entries[i].val);
        }
      }
      if (!(r->flags & VERIN_REC_INLINE)) free(r->entries);
      free(r);
    }
  } else if (verin_is_struct_v(v)) {
    VerinStruct* st = verin_as_struct(v);
    if (!(st->flags & VERIN_STR_ARENA) && verin_rc_dec_is_zero(&st->rc, st->flags)) {
      for (uint32_t i = 0; i < st->desc->nfields; i++) verin_release(st->fields[i]);
      free(st);
    }
  } else if (verin_is_tbuf_v(v)) {
    VerinTypedBuf* tb = verin_as_tbuf(v);
    if (!(tb->flags & VERIN_STR_ARENA) && verin_rc_dec_is_zero(&tb->rc, tb->flags)) {
      if (tb->elem_kind == VERIN_ELEM_VAL) {
        VerinVal* vp = (VerinVal*)tb->data;
        for (uint32_t i = 0; i < tb->len; i++) verin_release(vp[i]);
      }
      if (!(tb->flags & VERIN_TBUF_SLICE)) free(tb->data);
      free(tb);
    }
  }
}

void verin_release_val(VerinVal v) {
  verin_release(v);
}

static void verin_retain_durable(VerinVal v) {
  if (verin_is_num(v) || verin_is_null(v) || verin_is_bool(v)) return;
  if (verin_is_str(v)) {
    VerinStr* s = verin_as_str(v);
    if (!(s->flags & (VERIN_STR_ARENA | VERIN_STR_STATIC))) verin_rc_inc(&s->rc, s->flags);
  } else if (verin_is_list_v(v)) {
    VerinList* l = verin_as_list(v);
    if (!(l->flags & VERIN_STR_ARENA)) verin_rc_inc(&l->rc, l->flags);
  } else if (verin_is_rec_v(v)) {
    VerinRec* r = verin_as_rec(v);
    if (!(r->flags & VERIN_STR_ARENA)) verin_rc_inc(&r->rc, r->flags);
  } else if (verin_is_struct_v(v)) {
    VerinStruct* st = verin_as_struct(v);
    if (!(st->flags & VERIN_STR_ARENA)) verin_rc_inc(&st->rc, st->flags);
  } else if (verin_is_tbuf_v(v)) {
    VerinTypedBuf* tb = verin_as_tbuf(v);
    if (!(tb->flags & VERIN_STR_ARENA)) verin_rc_inc(&tb->rc, tb->flags);
  }
}

static void verin_unretain_live(VerinRtHeader* h, VerinVal v) {
  if (verin_is_num(v) || verin_is_null(v) || verin_is_bool(v)) return;
  if (verin_is_str(v)) {
    VerinStr* s = verin_as_str(v);
    if (!(s->flags & (VERIN_STR_ARENA | VERIN_STR_STATIC))) {
      if ((s->flags & VERIN_FLAG_SHARED) || s->rc <= 1) verin_defer_push(h, v);
      else s->rc--;
    }
  } else if (verin_is_list_v(v)) {
    VerinList* l = verin_as_list(v);
    if (!(l->flags & VERIN_STR_ARENA)) {
      if ((l->flags & VERIN_FLAG_SHARED) || l->rc <= 1) verin_defer_push(h, v);
      else l->rc--;
    }
  } else if (verin_is_rec_v(v)) {
    VerinRec* r = verin_as_rec(v);
    if (!(r->flags & VERIN_STR_ARENA)) {
      if ((r->flags & VERIN_FLAG_SHARED) || r->rc <= 1) verin_defer_push(h, v);
      else r->rc--;
    }
  } else if (verin_is_struct_v(v)) {
    VerinStruct* st = verin_as_struct(v);
    if (!(st->flags & VERIN_STR_ARENA)) {
      if ((st->flags & VERIN_FLAG_SHARED) || st->rc <= 1) verin_defer_push(h, v);
      else st->rc--;
    }
  } else if (verin_is_tbuf_v(v)) {
    VerinTypedBuf* tb = verin_as_tbuf(v);
    if (!(tb->flags & VERIN_STR_ARENA)) {
      if ((tb->flags & VERIN_FLAG_SHARED) || tb->rc <= 1) verin_defer_push(h, v);
      else tb->rc--;
    }
  }
}

VerinVal verin_promote(VerinRtHeader* h, VerinVal v) {
  (void)h;
  if (v < VERIN_TAG_STR) return v;
  if (verin_is_str(v)) {
    VerinStr* s = verin_as_str(v);
    if (s->flags & VERIN_STR_STATIC) return v; /* .rodata constant: zero-cost no-op! */
    if (!(s->flags & VERIN_STR_ARENA)) { verin_rc_inc(&s->rc, s->flags); return v; }
    VerinStr* hs = (VerinStr*)malloc(sizeof(VerinStr) + (size_t)s->len + 1u + VERIN_SIMD_GUARD);
    if (!hs) abort();
    char* data = (char*)(hs + 1);
    if (s->len > 0) memcpy(data, s->ptr, s->len);
    memset(data + s->len, 0, 1u + VERIN_SIMD_GUARD);
    hs->rc = 1;
    hs->len = s->len;
    hs->flags = s->flags & ~(VERIN_STR_ARENA | VERIN_STR_BUILDER);
    hs->hash = s->hash;
    hs->ptr = data;
    return verin_tag_ptr(VERIN_TAG_STR, hs);
  }
  if (verin_is_list_v(v)) {
    VerinList* l = verin_as_list(v);
    if (!(l->flags & VERIN_STR_ARENA)) { verin_rc_inc(&l->rc, l->flags); return v; }
    VerinList* hl = (VerinList*)malloc(sizeof(VerinList));
    if (!hl) abort();
    hl->rc = 1;
    hl->len = l->len;
    hl->cap = l->len > 8u ? l->len : 8u;
    hl->flags = 0;
    hl->items = (VerinVal*)malloc(sizeof(VerinVal) * hl->cap);
    for (uint32_t i = 0; i < l->len; i++) hl->items[i] = verin_promote(h, l->items[i]);
    return verin_tag_ptr(VERIN_TAG_LIST, hl);
  }
  if (verin_is_rec_v(v)) {
    VerinRec* r = verin_as_rec(v);
    if (!(r->flags & VERIN_STR_ARENA)) { verin_rc_inc(&r->rc, r->flags); return v; }
    /* Single-allocation flat promoted record for small (<= 4 key) records! */
    if (r->flags & VERIN_REC_FLAT) {
      VerinRec* hr = (VerinRec*)malloc(sizeof(VerinRec) + sizeof(VerinRecEntry) * r->len);
      if (!hr) abort();
      VerinRecEntry* ent = (VerinRecEntry*)(hr + 1);
      hr->rc = 1;
      hr->len = r->len;
      hr->used = r->len;
      hr->cap = r->len;
      hr->flags = VERIN_REC_FLAT | VERIN_REC_INLINE;
      hr->entries = ent;
      for (uint32_t i = 0; i < r->len; i++) {
        ent[i].key = verin_as_str(verin_promote(h, verin_tag_ptr(VERIN_TAG_STR, r->entries[i].key)));
        ent[i].val = verin_promote(h, r->entries[i].val);
        ent[i].hash = r->entries[i].hash;
        ent[i].state = 1;
      }
      return verin_tag_ptr(VERIN_TAG_REC, hr);
    }
    VerinRec* hr = (VerinRec*)malloc(sizeof(VerinRec));
    if (!hr) abort();
    hr->rc = 1;
    hr->len = r->len;
    hr->used = r->len; /* compact tombstones during durable promotion! */
    hr->cap = r->cap;
    hr->flags = 0;
    hr->entries = (VerinRecEntry*)calloc(r->cap, sizeof(VerinRecEntry));
    uint32_t mask = r->cap - 1u;
    for (uint32_t i = 0; i < r->cap; i++) {
      if (r->entries[i].state == 1) {
        uint32_t slot = r->entries[i].hash & mask;
        while (hr->entries[slot].state == 1) slot = (slot + 1u) & mask;
        hr->entries[slot].key = verin_as_str(verin_promote(h, verin_tag_ptr(VERIN_TAG_STR, r->entries[i].key)));
        hr->entries[slot].val = verin_promote(h, r->entries[i].val);
        hr->entries[slot].hash = r->entries[i].hash;
        hr->entries[slot].state = 1;
      }
    }
    return verin_tag_ptr(VERIN_TAG_REC, hr);
  }
  if (verin_is_struct_v(v)) {
    VerinStruct* st = verin_as_struct(v);
    if (!(st->flags & VERIN_STR_ARENA)) { verin_rc_inc(&st->rc, st->flags); return v; }
    uint32_t nf = st->desc->nfields;
    VerinStruct* hs = (VerinStruct*)malloc(sizeof(VerinStruct) + sizeof(VerinVal) * (size_t)nf);
    if (!hs) abort();
    hs->rc = 1;
    hs->flags = 0;
    hs->desc = st->desc;
    for (uint32_t i = 0; i < nf; i++) hs->fields[i] = verin_promote(h, st->fields[i]);
    return verin_tag_ptr(VERIN_TAG_STRUCT, hs);
  }
  if (verin_is_tbuf_v(v)) {
    VerinTypedBuf* tb = verin_as_tbuf(v);
    if (!(tb->flags & VERIN_STR_ARENA)) { verin_rc_inc(&tb->rc, tb->flags); return v; }
    VerinTypedBuf* ht = (VerinTypedBuf*)malloc(sizeof(VerinTypedBuf));
    if (!ht) abort();
    ht->rc = 1;
    ht->len = tb->len;
    if (tb->flags & VERIN_TBUF_BITSET) {
      uint32_t nw = (tb->len + 63u) >> 6;
      ht->cap = nw > 0 ? nw : 1u;
      ht->flags = VERIN_TBUF_BITSET;
      ht->elem_kind = VERIN_ELEM_U64;
      ht->elem_size = 8;
      ht->_pad = 0;
      ht->data = (uint8_t*)calloc(ht->cap, 8);
      if (nw > 0) memcpy(ht->data, tb->data, (size_t)nw * 8u);
      return verin_tag_ptr(VERIN_TAG_TBUF, ht);
    }
    ht->cap = tb->len > 8u ? tb->len : 8u;
    ht->flags = 0;
    ht->elem_kind = tb->elem_kind;
    ht->elem_size = tb->elem_size;
    ht->_pad = 0;
    ht->data = (uint8_t*)verin_simd_calloc((size_t)ht->cap * (size_t)ht->elem_size + VERIN_SIMD_GUARD);
    if (!ht->data) abort();
    if (tb->elem_kind == VERIN_ELEM_VAL) {
      VerinVal* dst = (VerinVal*)ht->data;
      const VerinVal* src = (const VerinVal*)tb->data;
      for (uint32_t i = 0; i < tb->len; i++) dst[i] = verin_promote(h, src[i]);
    } else if (tb->len > 0) {
      memcpy(ht->data, tb->data, (size_t)tb->len * (size_t)tb->elem_size);
    }
    return verin_tag_ptr(VERIN_TAG_TBUF, ht);
  }
  return v;
}

static __attribute__((noinline, cold)) void verin_store_durable_slow(VerinRtHeader* h, VerinVal* slot, VerinVal v, VerinVal old) {
  VerinVal promoted = verin_promote(h, v);
  *slot = promoted;
  verin_defer_push(h, old);
}

void verin_store_durable(VerinRtHeader* h, VerinVal* slot, VerinVal v) {
  VerinVal old = *slot;
  if (old == v) return;
  if (__builtin_expect((v < VERIN_TAG_STR) & (old < VERIN_TAG_STR), 1)) {
    *slot = v;
    return;
  }
  verin_store_durable_slow(h, slot, v, old);
}

/* O(1) in-place CoW mutation for durable `rec = rec.set(k, v)` when uniquely owned (rc == 1)! */
void verin_rec_set_durable(VerinRtHeader* h, VerinVal* slot, VerinVal kv, VerinVal val) {
  VerinVal cur = *slot;
  if (verin_is_rec_v(cur) && (verin_as_rec(cur)->flags & VERIN_REC_MAP)) {
    extern void verin_map_cow_durable(VerinRtHeader* h, VerinVal* slot);
    verin_map_cow_durable(h, slot);
    verin_map_set_fwd(h, *slot, kv, val);
    return;
  }
  VerinStr* key = verin_val_to_sstr(h, kv);
  if (is_proto_key(key->ptr, key->len)) return;
  if (__builtin_expect(verin_is_rec_v(cur), 1)) {
    VerinRec* r = verin_as_rec(cur);
    if (__builtin_expect(!(r->flags & (VERIN_STR_ARENA | VERIN_FLAG_SHARED)) && r->rc == 1, 1)) {
      if (__builtin_expect((r->flags & VERIN_REC_FLAT) != 0, 0)) {
        verin_rec_rehash(h, r, 8u);
      }
      if ((r->used + 1u) * 10u >= r->cap * 7u) {
        uint32_t ncap = (r->len * 2u >= r->cap) ? r->cap * 2u : r->cap;
        verin_rec_rehash(h, r, ncap);
      }
      uint32_t kh = verin_str_hash(key);
      uint32_t mask = r->cap - 1u;
      uint32_t idx = kh & mask;
      int32_t tomb = -1;
      while (true) {
        VerinRecEntry* e = &r->entries[idx];
        if (e->state == 0) {
          uint32_t dst = tomb >= 0 ? (uint32_t)tomb : idx;
          r->entries[dst].key = verin_as_str(verin_promote(h, verin_tag_ptr(VERIN_TAG_STR, key)));
          r->entries[dst].val = verin_promote(h, val);
          r->entries[dst].hash = kh;
          r->entries[dst].state = 1;
          r->len++;
          if (tomb < 0) r->used++;
          return;
        }
        if (e->state == 2) {
          if (tomb < 0) tomb = (int32_t)idx;
        } else if (e->hash == kh && verin_str_eq(e->key, key)) {
          VerinVal old_val = e->val;
          e->val = verin_promote(h, val);
          verin_defer_push(h, old_val);
          return;
        }
        idx = (idx + 1u) & mask;
      }
    }
  }
  verin_store_durable(h, slot, verin_rec_set_dyn(h, cur, kv, val));
}

/* O(1) in-place CoW mutation for durable `rec = rec.del(k)` when uniquely owned (rc == 1)! */
void verin_rec_del_durable(VerinRtHeader* h, VerinVal* slot, VerinVal kv) {
  VerinVal cur = *slot;
  if (verin_is_rec_v(cur) && (verin_as_rec(cur)->flags & VERIN_REC_MAP)) {
    extern void verin_map_cow_durable(VerinRtHeader* h, VerinVal* slot);
    verin_map_cow_durable(h, slot);
    verin_map_del_fwd(h, *slot, kv);
    return;
  }
  VerinStr* key = verin_val_to_sstr(h, kv);
  if (__builtin_expect(verin_is_rec_v(cur), 1)) {
    VerinRec* r = verin_as_rec(cur);
    if (__builtin_expect(!(r->flags & (VERIN_STR_ARENA | VERIN_FLAG_SHARED)) && r->rc == 1, 1)) {
      if (__builtin_expect((r->flags & VERIN_REC_FLAT) != 0, 0)) {
        verin_rec_rehash(h, r, 8u);
      }
      VerinRecEntry* e = verin_rec_find(r, key->ptr, key->len, verin_str_hash(key));
      if (e) {
        verin_defer_push(h, verin_tag_ptr(VERIN_TAG_STR, e->key));
        verin_defer_push(h, e->val);
        e->state = 2;
        r->len--;
      }
      return;
    }
  }
  verin_store_durable(h, slot, verin_rec_del_dyn(h, cur, kv));
}

/* O(1) in-place CoW mutation for durable `list[i] = v` when uniquely owned (rc == 1)! */
void verin_list_set_durable(VerinRtHeader* h, VerinVal* slot, VerinVal kv, int32_t op, VerinVal val) {
  VerinVal cur = *slot;
  if (__builtin_expect(verin_is_list_v(cur), 1)) {
    VerinList* l = verin_as_list(cur);
    if (__builtin_expect(!(l->flags & (VERIN_STR_ARENA | VERIN_FLAG_SHARED)) && l->rc == 1, 1)) {
      int32_t idx = verin_unbox_i32(kv);
      if (idx < 0) idx += (int32_t)l->len;
      if (__builtin_expect(idx >= 0 && (uint32_t)idx < l->len, 1)) {
        VerinVal old_el = l->items[idx];
        VerinVal nextVal = val;
        if (op != 0) {
          double c = verin_is_num(old_el) ? verin_unbox_f64(old_el) : 0.0;
          double r = verin_unbox_f64(val);
          nextVal = verin_box_f64(op == 1 ? (c + r) : (c - r));
        }
        if (old_el != nextVal) {
          if (__builtin_expect((nextVal < VERIN_TAG_STR) & (old_el < VERIN_TAG_STR), 1)) {
            l->items[idx] = nextVal;
          } else {
            l->items[idx] = verin_promote(h, nextVal);
            verin_defer_push(h, old_el);
          }
        }
      }
      return;
    }
  }
  VerinVal updated = verin_index_set_dyn(h, cur, kv, op, val);
  if (updated != cur) verin_store_durable(h, slot, updated);
}

/* O(1) amortized in-place append for durable `list = [...list, item]` when rc == 1! */
void verin_list_append_durable(VerinRtHeader* h, VerinVal* slot, VerinVal item) {
  VerinVal cur = *slot;
  if (__builtin_expect(verin_is_list_v(cur), 1)) {
    VerinList* l = verin_as_list(cur);
    if (__builtin_expect(!(l->flags & (VERIN_STR_ARENA | VERIN_FLAG_SHARED)) && l->rc == 1, 1)) {
      verin_list_push(h, cur, item);
      return;
    }
  }
  VerinVal out = verin_list_new(h);
  verin_list_extend(h, out, cur);
  verin_list_push(h, out, item);
  verin_store_durable(h, slot, out);
}

/* Zero-malloc in-place pop-front for durable `list = list.slice(1)` when rc == 1! */
void verin_list_slice1_durable(VerinRtHeader* h, VerinVal* slot) {
  VerinVal cur = *slot;
  if (__builtin_expect(verin_is_list_v(cur), 1)) {
    VerinList* l = verin_as_list(cur);
    if (__builtin_expect(!(l->flags & (VERIN_STR_ARENA | VERIN_FLAG_SHARED)) && l->rc == 1, 1)) {
      if (l->len > 0) {
        verin_defer_push(h, l->items[0]);
        l->len--;
        if (l->len > 0) memmove(l->items, l->items + 1, sizeof(VerinVal) * l->len);
      }
      return;
    }
  }
  verin_store_durable(h, slot, verin_list_slice(h, cur, 1));
}

void verin_list_shift_push_durable(VerinRtHeader* h, VerinVal* slot, VerinVal item) {
  VerinVal cur = *slot;
  if (__builtin_expect(verin_is_list_v(cur), 1)) {
    VerinList* l = verin_as_list(cur);
    if (__builtin_expect(!(l->flags & (VERIN_STR_ARENA | VERIN_FLAG_SHARED)) && l->rc == 1 && l->len > 0, 1)) {
      verin_defer_push(h, l->items[0]);
      if (l->len > 1) memmove(l->items, l->items + 1, sizeof(VerinVal) * (l->len - 1u));
      l->items[l->len - 1u] = verin_promote(h, item);
      return;
    }
  }
  VerinVal sl = verin_list_slice(h, cur, 1);
  verin_list_push(h, sl, item);
  verin_store_durable(h, slot, sl);
}

static bool verin_val_eq(VerinVal a, VerinVal b);

/* Zero-malloc in-place filter for durable `list = list | where(. != target)` when rc == 1! */
void verin_list_remove_eq_durable(VerinRtHeader* h, VerinVal* slot, VerinVal target) {
  VerinVal cur = *slot;
  if (__builtin_expect(verin_is_list_v(cur), 1)) {
    VerinList* l = verin_as_list(cur);
    if (__builtin_expect(!(l->flags & (VERIN_STR_ARENA | VERIN_FLAG_SHARED)) && l->rc == 1, 1)) {
      uint32_t w = 0;
      for (uint32_t i = 0; i < l->len; i++) {
        if (verin_val_eq(l->items[i], target)) {
          verin_defer_push(h, l->items[i]);
        } else {
          if (w != i) l->items[w] = l->items[i];
          w++;
        }
      }
      l->len = w;
      return;
    }
  }
  VerinVal out = verin_list_new(h);
  if (verin_is_list_v(cur)) {
    VerinList* l = verin_as_list(cur);
    for (uint32_t i = 0; i < l->len; i++) {
      if (!verin_val_eq(l->items[i], target)) verin_list_push(h, out, l->items[i]);
    }
  }
  verin_store_durable(h, slot, out);
}

/* Zero-malloc in-place move-to-back for durable `list = [...(list | where(. != target)), target]` when rc == 1! */
void verin_list_move_back_durable(VerinRtHeader* h, VerinVal* slot, VerinVal target) {
  verin_list_remove_eq_durable(h, slot, target);
  verin_list_append_durable(h, slot, target);
}

/* ===================== Operators & Builtins ===================== */

int32_t verin_val_len(VerinVal v) {
  if (verin_is_str(v)) return (int32_t)verin_as_str(v)->len;
  if (verin_is_list_v(v)) return (int32_t)verin_as_list(v)->len;
  if (verin_is_tbuf_v(v)) return (int32_t)verin_as_tbuf(v)->len;
  if (verin_is_cursor_v(v)) return (int32_t)verin_as_cursor(v)->len;
  if (verin_is_rec_v(v)) return (int32_t)verin_as_rec(v)->len;
  if (verin_is_struct_v(v)) return (int32_t)verin_as_struct(v)->desc->nfields;
  return 0;
}

static bool verin_val_eq(VerinVal a, VerinVal b) {
  if (a == b) {
    if (verin_is_num(a)) {
      double da;
      memcpy(&da, &a, sizeof(da));
      return !isnan(da);
    }
    return true;
  }
  if (verin_is_str(a) && verin_is_str(b)) return verin_str_eq(verin_as_str(a), verin_as_str(b));
  if (verin_is_num(a) && verin_is_num(b)) {
    double da, db;
    memcpy(&da, &a, sizeof(da));
    memcpy(&db, &b, sizeof(db));
    return da == db;
  }
  if (verin_is_struct_v(a) && verin_is_struct_v(b)) {
    VerinStruct* sa = verin_as_struct(a);
    VerinStruct* sb = verin_as_struct(b);
    if (sa->desc != sb->desc) return false;
    for (uint32_t i = 0; i < sa->desc->nfields; i++) {
      if (!verin_val_eq(sa->fields[i], sb->fields[i])) return false;
    }
    return true;
  }
  return false;
}

int32_t verin_val_eq_i32(VerinVal a, VerinVal b) {
  return verin_val_eq(a, b) ? 1 : 0;
}

int32_t verin_val_has(VerinRtHeader* h, VerinVal obj, VerinVal key) {
  if (verin_is_list_v(obj)) {
    VerinList* l = verin_as_list(obj);
    uint32_t n = l->len;
    const VerinVal* items = l->items;
    if (!verin_is_str(key) && !verin_is_struct_v(key)) {
      int is_zero_num = 0;
      if (verin_is_num(key)) {
        double dk; memcpy(&dk, &key, sizeof(dk));
        if (isnan(dk)) return 0;
        is_zero_num = (dk == 0.0);
      }
      uint32_t i = 0;
      if (!is_zero_num) {
#if defined(__AVX2__)
        __m256i vk = _mm256_set1_epi64x((long long)key);
        for (; i + 4u <= n; i += 4u) {
          __m256i eq = _mm256_cmpeq_epi64(_mm256_loadu_si256((const __m256i*)(items + i)), vk);
          if (_mm256_movemask_epi8(eq) != 0) return 1;
        }
#elif defined(__SSE4_1__)
        __m128i vk = _mm_set1_epi64x((long long)key);
        for (; i + 2u <= n; i += 2u) {
          __m128i eq = _mm_cmpeq_epi64(_mm_loadu_si128((const __m128i*)(items + i)), vk);
          if (_mm_movemask_epi8(eq) != 0) return 1;
        }
#elif defined(__wasm_simd128__)
        v128_t vk = wasm_i64x2_splat((int64_t)key);
        for (; i + 2u <= n; i += 2u) {
          if (wasm_v128_any_true(wasm_i64x2_eq(wasm_v128_load(items + i), vk))) return 1;
        }
#endif
        for (; i < n; i++) if (items[i] == key) return 1;
        return 0;
      } else {
        /* +0.0 == -0.0: match (v & 0x7fffffffffffffffULL) == 0 */
#if defined(__AVX2__)
        __m256i vmask = _mm256_set1_epi64x(0x7fffffffffffffffLL);
        __m256i vzero = _mm256_setzero_si256();
        for (; i + 4u <= n; i += 4u) {
          __m256i v = _mm256_and_si256(_mm256_loadu_si256((const __m256i*)(items + i)), vmask);
          if (_mm256_movemask_epi8(_mm256_cmpeq_epi64(v, vzero)) != 0) return 1;
        }
#elif defined(__wasm_simd128__)
        v128_t vmask = wasm_i64x2_splat(0x7fffffffffffffffLL);
        v128_t vzero = wasm_i64x2_splat(0);
        for (; i + 2u <= n; i += 2u) {
          if (wasm_v128_any_true(wasm_i64x2_eq(wasm_v128_and(wasm_v128_load(items + i), vmask), vzero))) return 1;
        }
#endif
        for (; i < n; i++) if ((items[i] & 0x7fffffffffffffffULL) == 0ULL) return 1;
        return 0;
      }
    }
    for (uint32_t i = 0; i < n; i++) {
      if (verin_val_eq(items[i], key)) return 1;
    }
    return 0;
  }
  if (verin_is_struct_v(obj)) {
    VerinStr* ks = verin_val_to_sstr(h, key);
    return verin_struct_find_slot_sstr(verin_as_struct(obj)->desc, ks) >= 0 ? 1 : 0;
  }
  if (verin_is_rec_v(obj)) {
    if (verin_as_rec(obj)->flags & VERIN_REC_MAP) return verin_map_has_fwd(h, obj, key);
    VerinStr* ks = verin_val_to_sstr(h, key);
    return verin_rec_find(verin_as_rec(obj), ks->ptr, ks->len, verin_str_hash(ks)) != NULL ? 1 : 0;
  }
  return verin_str_index_of(h, obj, key, 0) >= 0 ? 1 : 0;
}

static inline int verin_str_cmp_raw(const VerinStr* sa, const VerinStr* sb) {
  uint32_t m = sa->len < sb->len ? sa->len : sb->len;
  int c = m ? memcmp(sa->ptr, sb->ptr, m) : 0;
  if (c != 0) return c;
  return (sa->len > sb->len) - (sa->len < sb->len);
}

VerinVal verin_bin_op(VerinRtHeader* h, int32_t op, VerinVal a, VerinVal b) {
  switch (op) {
    case 1: /* + */
      if (verin_is_list_v(a) && verin_is_list_v(b)) {
        VerinVal out = verin_list_new(h);
        verin_list_extend(h, out, a);
        verin_list_extend(h, out, b);
        return out;
      }
      if (verin_is_str(a) || verin_is_str(b)) return verin_str_concat(h, a, b);
      return verin_box_f64(verin_unbox_f64(a) + verin_unbox_f64(b));
    case 2: return verin_box_f64(verin_unbox_f64(a) - verin_unbox_f64(b));
    case 3: return verin_box_f64(verin_unbox_f64(a) * verin_unbox_f64(b));
    case 4: return verin_box_f64(verin_unbox_f64(a) / verin_unbox_f64(b));
    case 5: return verin_box_f64(fmod(verin_unbox_f64(a), verin_unbox_f64(b)));
    case 6: return verin_val_eq(a, b) ? VERIN_TRUE : VERIN_FALSE;
    case 7: return verin_val_eq(a, b) ? VERIN_FALSE : VERIN_TRUE;
    case 8: /* < */
      if (verin_is_str(a) && verin_is_str(b)) return verin_str_cmp_raw(verin_as_str(a), verin_as_str(b)) < 0 ? VERIN_TRUE : VERIN_FALSE;
      return (verin_unbox_f64(a) < verin_unbox_f64(b)) ? VERIN_TRUE : VERIN_FALSE;
    case 9: /* <= */
      if (verin_is_str(a) && verin_is_str(b)) return verin_str_cmp_raw(verin_as_str(a), verin_as_str(b)) <= 0 ? VERIN_TRUE : VERIN_FALSE;
      return (verin_unbox_f64(a) <= verin_unbox_f64(b)) ? VERIN_TRUE : VERIN_FALSE;
    case 10: /* > */
      if (verin_is_str(a) && verin_is_str(b)) return verin_str_cmp_raw(verin_as_str(a), verin_as_str(b)) > 0 ? VERIN_TRUE : VERIN_FALSE;
      return (verin_unbox_f64(a) > verin_unbox_f64(b)) ? VERIN_TRUE : VERIN_FALSE;
    case 11: /* >= */
      if (verin_is_str(a) && verin_is_str(b)) return verin_str_cmp_raw(verin_as_str(a), verin_as_str(b)) >= 0 ? VERIN_TRUE : VERIN_FALSE;
      return (verin_unbox_f64(a) >= verin_unbox_f64(b)) ? VERIN_TRUE : VERIN_FALSE;
    case 12: return verin_is_truthy(a) ? b : a;
    case 13: return verin_is_truthy(a) ? a : b;
    case 14: return !verin_is_null(a) ? a : b;
    default: return VERIN_NULL;
  }
}

VerinVal verin_un_op(VerinRtHeader* h, int32_t op, VerinVal a) {
  (void)h;
  if (op == 1) return verin_is_truthy(a) ? VERIN_FALSE : VERIN_TRUE;
  if (op == 2) return verin_box_f64(-verin_unbox_f64(a));
  return VERIN_NULL;
}

int32_t verin_in_range(VerinVal v, double start, double end, int32_t inclusive) {
  if (!verin_is_num(v)) return 0;
  double d = verin_unbox_f64(v);
  return (d >= start && (inclusive ? d <= end : d < end)) ? 1 : 0;
}

VerinVal verin_range_new(VerinRtHeader* h, VerinVal start_v, VerinVal end_v, int32_t inclusive) {
  int32_t s = verin_unbox_i32(start_v);
  int32_t e = verin_unbox_i32(end_v);
  int32_t lim = inclusive ? e : e - 1;
  VerinVal out = verin_list_new(h);
  for (int32_t i = s; i <= lim; i++) verin_list_push(h, out, verin_box_f64((double)i));
  return out;
}

/* ===================== Machine Control & Math ===================== */

VerinVal verin_event_arg(VerinRtHeader* h, uint32_t idx) {
  return idx < h->event_argc ? h->event_args[idx] : VERIN_NULL;
}

static __attribute__((noinline, cold)) void verin_emit_grow(VerinRtHeader* h) {
  uint32_t ncap = h->emits.cap ? h->emits.cap * 2u : 8u;
  h->emits.items = (VerinEmit*)realloc(h->emits.items, sizeof(VerinEmit) * ncap);
  h->emits.cap = ncap;
}

static inline VerinEmit* verin_emit_slot(VerinRtHeader* h, const char* port, uint32_t port_len, uint32_t argc) {
  if (__builtin_expect(h->emits.len >= h->emits.cap, 0)) {
    verin_emit_grow(h);
  }
  VerinEmit* em = &h->emits.items[h->emits.len++];
  em->port = port;
  em->port_len = port_len;
  em->argc = argc;
  return em;
}

void verin_emit0(VerinRtHeader* h, const char* port, uint32_t port_len) {
  (void)verin_emit_slot(h, port, port_len, 0);
}

void verin_emit1(VerinRtHeader* h, const char* port, uint32_t port_len, VerinVal a0) {
  VerinEmit* em = verin_emit_slot(h, port, port_len, 1);
  em->args[0] = a0;
}

void verin_emit2(VerinRtHeader* h, const char* port, uint32_t port_len, VerinVal a0, VerinVal a1) {
  VerinEmit* em = verin_emit_slot(h, port, port_len, 2);
  em->args[0] = a0;
  em->args[1] = a1;
}

void verin_emit3(VerinRtHeader* h, const char* port, uint32_t port_len, VerinVal a0, VerinVal a1, VerinVal a2) {
  VerinEmit* em = verin_emit_slot(h, port, port_len, 3);
  em->args[0] = a0;
  em->args[1] = a1;
  em->args[2] = a2;
}

void verin_emit4(VerinRtHeader* h, const char* port, uint32_t port_len, VerinVal a0, VerinVal a1, VerinVal a2, VerinVal a3) {
  VerinEmit* em = verin_emit_slot(h, port, port_len, 4);
  em->args[0] = a0;
  em->args[1] = a1;
  em->args[2] = a2;
  em->args[3] = a3;
}

void verin_emit_event(VerinRtHeader* h, const char* port, uint32_t port_len, VerinVal args_list) {
  uint32_t n = 0;
  VerinList* l = verin_is_list_v(args_list) ? verin_as_list(args_list) : NULL;
  if (l) n = l->len < 8u ? l->len : 8u;
  VerinEmit* em = verin_emit_slot(h, port, port_len, n);
  for (uint32_t i = 0; i < n; i++) em->args[i] = l->items[i];
}

void verin_transition(VerinRtHeader* h, int32_t target_id, VerinVal args_list) {
  h->pending_target_id = target_id;
  h->pending_args = args_list;
}

void verin_finish(VerinRtHeader* h, int32_t final_id, VerinVal result) {
  h->state_id = final_id;
  h->done = 1;
  verin_store_durable(h, &h->output, result);
}

VerinVal verin_math_call(VerinRtHeader* h, const char* fn, uint32_t fn_len, VerinVal args_list) {
  (void)h;
  VerinList* args = verin_is_list_v(args_list) ? verin_as_list(args_list) : NULL;
  uint32_t n = args ? args->len : 0;
  double a0 = n > 0 ? verin_unbox_f64(args->items[0]) : 0.0;
  double a1 = n > 1 ? verin_unbox_f64(args->items[1]) : 0.0;
  if (fn_len == 3 && memcmp(fn, "abs", 3) == 0) return verin_box_f64(fabs(a0));
  if (fn_len == 5 && memcmp(fn, "floor", 5) == 0) return verin_box_f64(floor(a0));
  if (fn_len == 4 && memcmp(fn, "ceil", 4) == 0) return verin_box_f64(ceil(a0));
  if (fn_len == 5 && memcmp(fn, "round", 5) == 0) {
    if (n >= 2 && a1 > 0.0 && a1 <= 15.0) {
      double p = pow(10.0, trunc(a1));
      return verin_box_f64(floor(a0 * p + 0.5) / p);
    }
    return verin_box_f64(floor(a0 + 0.5));
  }
  if (fn_len == 3 && memcmp(fn, "pow", 3) == 0) return verin_box_f64(pow(a0, a1));
  if (fn_len == 3 && memcmp(fn, "min", 3) == 0) {
    double m = a0;
    for (uint32_t i = 1; i < n; i++) {
      double x = verin_unbox_f64(args->items[i]);
      if (x < m) m = x;
    }
    return verin_box_f64(m);
  }
  if (fn_len == 3 && memcmp(fn, "max", 3) == 0) {
    double m = a0;
    for (uint32_t i = 1; i < n; i++) {
      double x = verin_unbox_f64(args->items[i]);
      if (x > m) m = x;
    }
    return verin_box_f64(m);
  }
  if (fn_len == 4 && memcmp(fn, "imul", 4) == 0) {
    uint32_t ua = (uint32_t)(int64_t)a0, ub = (uint32_t)(int64_t)a1;
    return verin_box_f64((double)(uint32_t)(ua * ub));
  }
  if (fn_len == 4 && memcmp(fn, "uadd", 4) == 0) {
    uint32_t ua = (uint32_t)(int64_t)a0, ub = (uint32_t)(int64_t)a1;
    return verin_box_f64((double)(uint32_t)(ua + ub));
  }
  if (fn_len == 4 && memcmp(fn, "rotl", 4) == 0) {
    uint32_t ux = (uint32_t)(int64_t)a0, r = ((uint32_t)(int64_t)a1) & 31u;
    return verin_box_f64((double)(r ? ((ux << r) | (ux >> (32u - r))) : ux));
  }
  return VERIN_NULL;
}

/* v0.5 Zero-Underscore String Dot-Namespace & str.builder() Primitives */
int32_t verin_str_is_blank(VerinRtHeader* h, VerinVal sv) {
  VerinStr* s = verin_val_to_sstr(h, sv);
  uint32_t i = 0, n = s->len;
  const char* p = s->ptr;
#if defined(__wasm_simd128__)
  if (n >= 16u) {
    v128_t vsp = wasm_i8x16_splat(' '), vtb = wasm_i8x16_splat('\t');
    v128_t vcr = wasm_i8x16_splat('\r'), vlf = wasm_i8x16_splat('\n');
    for (; i + 16u <= n; i += 16u) {
      v128_t v = wasm_v128_load(p + i);
      v128_t ws = wasm_v128_or(wasm_v128_or(wasm_i8x16_eq(v, vsp), wasm_i8x16_eq(v, vtb)),
                               wasm_v128_or(wasm_i8x16_eq(v, vcr), wasm_i8x16_eq(v, vlf)));
      if (wasm_i8x16_bitmask(ws) != 0xffff) return 0;
    }
  }
#elif defined(__AVX2__)
  if (n >= 32u) {
    __m256i vsp = _mm256_set1_epi8(' '), vtb = _mm256_set1_epi8('\t');
    __m256i vcr = _mm256_set1_epi8('\r'), vlf = _mm256_set1_epi8('\n');
    for (; i + 32u <= n; i += 32u) {
      __m256i v = _mm256_loadu_si256((const __m256i*)(p + i));
      __m256i ws = _mm256_or_si256(_mm256_or_si256(_mm256_cmpeq_epi8(v, vsp), _mm256_cmpeq_epi8(v, vtb)),
                                   _mm256_or_si256(_mm256_cmpeq_epi8(v, vcr), _mm256_cmpeq_epi8(v, vlf)));
      if ((uint32_t)_mm256_movemask_epi8(ws) != 0xffffffffu) return 0;
    }
  }
#elif defined(__SSE2__)
  if (n >= 16u) {
    __m128i vsp = _mm_set1_epi8(' '), vtb = _mm_set1_epi8('\t');
    __m128i vcr = _mm_set1_epi8('\r'), vlf = _mm_set1_epi8('\n');
    for (; i + 16u <= n; i += 16u) {
      __m128i v = _mm_loadu_si128((const __m128i*)(p + i));
      __m128i ws = _mm_or_si128(_mm_or_si128(_mm_cmpeq_epi8(v, vsp), _mm_cmpeq_epi8(v, vtb)),
                                _mm_or_si128(_mm_cmpeq_epi8(v, vcr), _mm_cmpeq_epi8(v, vlf)));
      if (_mm_movemask_epi8(ws) != 0xffff) return 0;
    }
  }
#endif
  for (; i < n; i++) {
    unsigned char c = (unsigned char)p[i];
    if (c != ' ' && c != '\t' && c != '\n' && c != '\r') return 0;
  }
  return 1;
}

int32_t verin_str_is_ascii(VerinRtHeader* h, VerinVal sv) {
  VerinStr* s = verin_val_to_sstr(h, sv);
  uint32_t i = 0, n = s->len;
  const char* p = s->ptr;
#if defined(__wasm_simd128__)
  for (; i + 16 <= n; i += 16) {
    if (wasm_i8x16_bitmask(wasm_v128_load(p + i)) != 0) return 0;
  }
#elif defined(__AVX2__)
  for (; i + 32u <= n; i += 32u) {
    if (_mm256_movemask_epi8(_mm256_loadu_si256((const __m256i*)(p + i))) != 0) return 0;
  }
#elif defined(__SSE2__)
  for (; i + 16u <= n; i += 16u) {
    if (_mm_movemask_epi8(_mm_loadu_si128((const __m128i*)(p + i))) != 0) return 0;
  }
#endif
  for (; i < n; i++) {
    if ((unsigned char)p[i] > 127u) return 0;
  }
  return 1;
}

int32_t verin_str_eq_nocase(VerinRtHeader* h, VerinVal av, VerinVal bv) {
  VerinStr* a = verin_val_to_sstr(h, av);
  VerinStr* b = verin_val_to_sstr(h, bv);
  if (a->len != b->len) return 0;
  uint32_t i = 0, n = a->len;
#if defined(__wasm_simd128__)
  if (n >= 16) {
    v128_t vA = wasm_i8x16_splat('A');
    v128_t v26 = wasm_i8x16_splat(26);
    v128_t v20 = wasm_i8x16_splat(0x20);
    for (; i + 16 <= n; i += 16) {
      v128_t ca = wasm_v128_load(a->ptr + i);
      v128_t cb = wasm_v128_load(b->ptr + i);
      ca = wasm_v128_or(ca, wasm_v128_and(wasm_u8x16_lt(wasm_i8x16_sub(ca, vA), v26), v20));
      cb = wasm_v128_or(cb, wasm_v128_and(wasm_u8x16_lt(wasm_i8x16_sub(cb, vA), v26), v20));
      if (wasm_i8x16_bitmask(wasm_i8x16_eq(ca, cb)) != 0xffff) return 0;
    }
  }
#elif defined(__AVX2__)
  if (n >= 32u) {
    __m256i vAm1 = _mm256_set1_epi8('A' - 1);
    __m256i vZp1 = _mm256_set1_epi8('Z' + 1);
    __m256i v20 = _mm256_set1_epi8(0x20);
    for (; i + 32u <= n; i += 32u) {
      __m256i ca = _mm256_loadu_si256((const __m256i*)(a->ptr + i));
      __m256i cb = _mm256_loadu_si256((const __m256i*)(b->ptr + i));
      ca = _mm256_or_si256(ca, _mm256_and_si256(_mm256_and_si256(_mm256_cmpgt_epi8(ca, vAm1), _mm256_cmpgt_epi8(vZp1, ca)), v20));
      cb = _mm256_or_si256(cb, _mm256_and_si256(_mm256_and_si256(_mm256_cmpgt_epi8(cb, vAm1), _mm256_cmpgt_epi8(vZp1, cb)), v20));
      if ((uint32_t)_mm256_movemask_epi8(_mm256_cmpeq_epi8(ca, cb)) != 0xffffffffu) return 0;
    }
  }
#elif defined(__SSE2__)
  if (n >= 16u) {
    __m128i vAm1 = _mm_set1_epi8('A' - 1);
    __m128i vZp1 = _mm_set1_epi8('Z' + 1);
    __m128i v20 = _mm_set1_epi8(0x20);
    for (; i + 16u <= n; i += 16u) {
      __m128i ca = _mm_loadu_si128((const __m128i*)(a->ptr + i));
      __m128i cb = _mm_loadu_si128((const __m128i*)(b->ptr + i));
      ca = _mm_or_si128(ca, _mm_and_si128(_mm_and_si128(_mm_cmpgt_epi8(ca, vAm1), _mm_cmpgt_epi8(vZp1, ca)), v20));
      cb = _mm_or_si128(cb, _mm_and_si128(_mm_and_si128(_mm_cmpgt_epi8(cb, vAm1), _mm_cmpgt_epi8(vZp1, cb)), v20));
      if (_mm_movemask_epi8(_mm_cmpeq_epi8(ca, cb)) != 0xffff) return 0;
    }
  }
#endif
  for (; i < n; i++) {
    unsigned char ca = (unsigned char)a->ptr[i];
    unsigned char cb = (unsigned char)b->ptr[i];
    if (ca >= 'A' && ca <= 'Z') ca += 32;
    if (cb >= 'A' && cb <= 'Z') cb += 32;
    if (ca != cb) return 0;
  }
  return 1;
}

int32_t verin_str_find_last_byte(VerinRtHeader* h, VerinVal sv, int32_t ch) {
  if (verin_is_tbuf_v(sv)) return verin_bytes_find_last(h, sv, ch);
  VerinStr* s = verin_val_to_sstr(h, sv);
  return verin_rfind_byte_raw((const uint8_t*)s->ptr, s->len, (uint8_t)(ch & 0xff));
}

int32_t verin_str_find_last(VerinRtHeader* h, VerinVal sv, VerinVal sub_v) {
  if (verin_is_tbuf_v(sv)) return verin_bytes_find_last(h, sv, (int32_t)verin_unbox_f64(sub_v));
  VerinStr* s = verin_val_to_sstr(h, sv);
  VerinStr* sub = verin_val_to_sstr(h, sub_v);
  if (sub->len == 0) return (int32_t)s->len;
  if (sub->len > s->len) return -1;
  if (sub->len == 1) return verin_str_find_last_byte(h, verin_tag_ptr(VERIN_TAG_STR, s), (unsigned char)sub->ptr[0]);
  const char* hay = s->ptr;
  const char* ndl = sub->ptr;
  uint32_t m = sub->len;
  uint32_t max_pos = s->len - m;
  int32_t pos = (int32_t)max_pos;
  char fch = ndl[0], lch = ndl[m - 1u];
#if defined(__AVX2__)
  if (max_pos >= 31u) {
    __m256i vf = _mm256_set1_epi8(fch);
    __m256i vl = _mm256_set1_epi8(lch);
    while (pos >= 31) {
      int32_t base = pos - 31;
      __m256i eqf = _mm256_cmpeq_epi8(_mm256_loadu_si256((const __m256i*)(hay + base)), vf);
      __m256i eql = _mm256_cmpeq_epi8(_mm256_loadu_si256((const __m256i*)(hay + base + (m - 1u))), vl);
      uint32_t mask = (uint32_t)_mm256_movemask_epi8(_mm256_and_si256(eqf, eql));
      while (mask) {
        int bit = 31 - __builtin_clz(mask);
        if (m <= 2u || memcmp(hay + base + bit + 1, ndl + 1, m - 2u) == 0) return base + bit;
        mask &= ~(1u << bit);
      }
      pos = base - 1;
    }
  }
#elif defined(__SSE2__)
  if (max_pos >= 15u) {
    __m128i vf = _mm_set1_epi8(fch);
    __m128i vl = _mm_set1_epi8(lch);
    while (pos >= 15) {
      int32_t base = pos - 15;
      __m128i eqf = _mm_cmpeq_epi8(_mm_loadu_si128((const __m128i*)(hay + base)), vf);
      __m128i eql = _mm_cmpeq_epi8(_mm_loadu_si128((const __m128i*)(hay + base + (m - 1u))), vl);
      uint32_t mask = (uint32_t)_mm_movemask_epi8(_mm_and_si128(eqf, eql));
      while (mask) {
        int bit = 31 - __builtin_clz(mask);
        if (m <= 2u || memcmp(hay + base + bit + 1, ndl + 1, m - 2u) == 0) return base + bit;
        mask &= ~(1u << bit);
      }
      pos = base - 1;
    }
  }
#elif defined(__wasm_simd128__)
  if (max_pos >= 15u) {
    v128_t vf = wasm_i8x16_splat((int8_t)fch);
    v128_t vl = wasm_i8x16_splat((int8_t)lch);
    while (pos >= 15) {
      int32_t base = pos - 15;
      v128_t eqf = wasm_i8x16_eq(wasm_v128_load(hay + base), vf);
      v128_t eql = wasm_i8x16_eq(wasm_v128_load(hay + base + (m - 1u)), vl);
      uint32_t mask = (uint32_t)wasm_i8x16_bitmask(wasm_v128_and(eqf, eql));
      while (mask) {
        int bit = 31 - __builtin_clz(mask);
        if (m <= 2u || memcmp(hay + base + bit + 1, ndl + 1, m - 2u) == 0) return base + bit;
        mask &= ~(1u << bit);
      }
      pos = base - 1;
    }
  }
#endif
  for (; pos >= 0; pos--) {
    if (hay[pos] == fch && hay[pos + (int32_t)(m - 1u)] == lch &&
        (m <= 2u || memcmp(hay + pos + 1, ndl + 1, m - 2u) == 0)) return pos;
  }
  return -1;
}

VerinVal verin_str_trim_start(VerinRtHeader* h, VerinVal sv) {
  VerinStr* s = verin_val_to_sstr(h, sv);
  uint32_t start = verin_skip_ws_fwd(s->ptr, 0, s->len);
  if (start == 0) return verin_tag_ptr(VERIN_TAG_STR, s);
  if (__builtin_expect((s->flags & VERIN_STR_BUILDER) != 0, 0)) s->rc++;
  return verin_tag_ptr(VERIN_TAG_STR, verin_str_alloc_arena(h, s->ptr + start, s->len - start, s->flags & VERIN_STR_ASCII));
}

VerinVal verin_str_trim_end(VerinRtHeader* h, VerinVal sv) {
  VerinStr* s = verin_val_to_sstr(h, sv);
  uint32_t end = verin_skip_ws_bwd(s->ptr, 0, s->len);
  if (end == s->len) return verin_tag_ptr(VERIN_TAG_STR, s);
  if (__builtin_expect((s->flags & VERIN_STR_BUILDER) != 0, 0)) s->rc++;
  return verin_tag_ptr(VERIN_TAG_STR, verin_str_alloc_arena(h, s->ptr, end, s->flags & VERIN_STR_ASCII));
}

VerinVal verin_str_strip_prefix(VerinRtHeader* h, VerinVal sv, VerinVal pre_v) {
  VerinStr* s = verin_val_to_sstr(h, sv);
  VerinStr* pre = verin_val_to_sstr(h, pre_v);
  if (pre->len > s->len || memcmp(s->ptr, pre->ptr, pre->len) != 0) return VERIN_NULL;
  if (__builtin_expect((s->flags & VERIN_STR_BUILDER) != 0, 0)) s->rc++;
  return verin_tag_ptr(VERIN_TAG_STR, verin_str_alloc_arena(h, s->ptr + pre->len, s->len - pre->len, s->flags & VERIN_STR_ASCII));
}

VerinVal verin_str_strip_suffix(VerinRtHeader* h, VerinVal sv, VerinVal suf_v) {
  VerinStr* s = verin_val_to_sstr(h, sv);
  VerinStr* suf = verin_val_to_sstr(h, suf_v);
  if (suf->len > s->len || memcmp(s->ptr + (s->len - suf->len), suf->ptr, suf->len) != 0) return VERIN_NULL;
  if (__builtin_expect((s->flags & VERIN_STR_BUILDER) != 0, 0)) s->rc++;
  return verin_tag_ptr(VERIN_TAG_STR, verin_str_alloc_arena(h, s->ptr, s->len - suf->len, s->flags & VERIN_STR_ASCII));
}

VerinVal verin_str_lines(VerinRtHeader* h, VerinVal sv) {
  VerinStr* s = verin_val_to_sstr(h, sv);
  if (s->len == 0) return verin_list_new(h);
  const char* p = s->ptr;
  uint32_t n = s->len;
  uint32_t ascii = (s->flags & VERIN_STR_ASCII) | VERIN_STR_ARENA;
  if (__builtin_expect((s->flags & VERIN_STR_BUILDER) != 0, 0)) s->rc++;
  /* Count lines in 1 SIMD pass so we can allocate VerinList + items + VerinStr[] in a single arena slab! */
  uint32_t nl_cnt = 0, i = 0;
#if defined(__AVX2__)
  if (n >= 32u) {
    const __m256i vnl = _mm256_set1_epi8('\n');
    for (; i + 32u <= n; i += 32u) {
      uint32_t m = (uint32_t)_mm256_movemask_epi8(_mm256_cmpeq_epi8(_mm256_loadu_si256((const __m256i*)(p + i)), vnl));
      nl_cnt += (uint32_t)__builtin_popcount(m);
    }
  }
#elif defined(__SSE2__)
  if (n >= 16u) {
    const __m128i vnl = _mm_set1_epi8('\n');
    for (; i + 16u <= n; i += 16u) {
      uint32_t m = (uint32_t)_mm_movemask_epi8(_mm_cmpeq_epi8(_mm_loadu_si128((const __m128i*)(p + i)), vnl));
      nl_cnt += (uint32_t)__builtin_popcount(m);
    }
  }
#elif defined(__wasm_simd128__)
  if (n >= 16u) {
    const v128_t vnl = wasm_i8x16_splat('\n');
    for (; i + 16u <= n; i += 16u) {
      uint32_t m = (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(wasm_v128_load(p + i), vnl));
      nl_cnt += (uint32_t)__builtin_popcount(m);
    }
  }
#endif
  for (; i < n; i++) if (p[i] == '\n') nl_cnt++;
  uint32_t nlines = nl_cnt + (p[n - 1u] == '\n' ? 0u : 1u);
  uint32_t cap = nlines > 8u ? nlines : 8u;
  size_t list_sz = (sizeof(VerinList) + 7u) & ~7u;
  size_t items_sz = sizeof(VerinVal) * (size_t)cap;
  size_t strs_sz = sizeof(VerinStr) * (size_t)nlines;
  uint8_t* mem = (uint8_t*)verin_arena_alloc(&h->arena, list_sz + items_sz + strs_sz);
  VerinList* l = (VerinList*)mem;
  VerinVal* items = (VerinVal*)(mem + list_sz);
  VerinStr* strs = (VerinStr*)(mem + list_sz + items_sz);
  l->rc = 1; l->len = nlines; l->cap = cap; l->flags = VERIN_STR_ARENA; l->items = items;
  uint32_t li = 0, line_start = 0, pos = 0;
#if defined(__AVX2__)
  if (n >= 32u) {
    const __m256i vnl = _mm256_set1_epi8('\n');
    for (; pos + 32u <= n; pos += 32u) {
      uint32_t m = (uint32_t)_mm256_movemask_epi8(_mm256_cmpeq_epi8(_mm256_loadu_si256((const __m256i*)(p + pos)), vnl));
      while (m) {
        uint32_t end = pos + (uint32_t)__builtin_ctz(m);
        uint32_t lend = (end > line_start && p[end - 1u] == '\r') ? end - 1u : end;
        VerinStr* st = &strs[li];
        st->rc = 1; st->len = lend - line_start; st->flags = ascii; st->hash = 0; st->ptr = (char*)(p + line_start);
        items[li++] = verin_tag_ptr(VERIN_TAG_STR, st);
        line_start = end + 1u;
        m &= m - 1u;
      }
    }
  }
#elif defined(__SSE2__)
  if (n >= 16u) {
    const __m128i vnl = _mm_set1_epi8('\n');
    for (; pos + 16u <= n; pos += 16u) {
      uint32_t m = (uint32_t)_mm_movemask_epi8(_mm_cmpeq_epi8(_mm_loadu_si128((const __m128i*)(p + pos)), vnl));
      while (m) {
        uint32_t end = pos + (uint32_t)__builtin_ctz(m);
        uint32_t lend = (end > line_start && p[end - 1u] == '\r') ? end - 1u : end;
        VerinStr* st = &strs[li];
        st->rc = 1; st->len = lend - line_start; st->flags = ascii; st->hash = 0; st->ptr = (char*)(p + line_start);
        items[li++] = verin_tag_ptr(VERIN_TAG_STR, st);
        line_start = end + 1u;
        m &= m - 1u;
      }
    }
  }
#elif defined(__wasm_simd128__)
  if (n >= 16u) {
    const v128_t vnl = wasm_i8x16_splat('\n');
    for (; pos + 16u <= n; pos += 16u) {
      uint32_t m = (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(wasm_v128_load(p + pos), vnl));
      while (m) {
        uint32_t end = pos + (uint32_t)__builtin_ctz(m);
        uint32_t lend = (end > line_start && p[end - 1u] == '\r') ? end - 1u : end;
        VerinStr* st = &strs[li];
        st->rc = 1; st->len = lend - line_start; st->flags = ascii; st->hash = 0; st->ptr = (char*)(p + line_start);
        items[li++] = verin_tag_ptr(VERIN_TAG_STR, st);
        line_start = end + 1u;
        m &= m - 1u;
      }
    }
  }
#endif
  for (; pos < n; pos++) {
    if (p[pos] == '\n') {
      uint32_t lend = (pos > line_start && p[pos - 1u] == '\r') ? pos - 1u : pos;
      VerinStr* st = &strs[li];
      st->rc = 1; st->len = lend - line_start; st->flags = ascii; st->hash = 0; st->ptr = (char*)(p + line_start);
      items[li++] = verin_tag_ptr(VERIN_TAG_STR, st);
      line_start = pos + 1u;
    }
  }
  if (line_start < n) {
    uint32_t lend = (n > line_start && p[n - 1u] == '\r') ? n - 1u : n;
    VerinStr* st = &strs[li];
    st->rc = 1; st->len = lend - line_start; st->flags = ascii; st->hash = 0; st->ptr = (char*)(p + line_start);
    items[li++] = verin_tag_ptr(VERIN_TAG_STR, st);
  }
  l->len = li;
  return verin_tag_ptr(VERIN_TAG_LIST, l);
}

VerinVal verin_str_chars(VerinRtHeader* h, VerinVal sv) {
  VerinStr* s = verin_val_to_sstr(h, sv);
  uint32_t n = s->len;
  uint32_t cap = n > 8u ? n : 8u;
  size_t list_sz = (sizeof(VerinList) + 7u) & ~7u;
  uint8_t* mem = (uint8_t*)verin_arena_alloc(&h->arena, list_sz + sizeof(VerinVal) * (size_t)cap);
  VerinList* l = (VerinList*)mem;
  VerinVal* items = (VerinVal*)(mem + list_sz);
  l->rc = 1; l->len = n; l->cap = cap; l->flags = VERIN_STR_ARENA; l->items = items;
  const uint8_t* p = (const uint8_t*)s->ptr;
  if (s->flags & VERIN_STR_ASCII) {
    uint64_t base_val = verin_tag_ptr(VERIN_TAG_STR, (void*)&VERIN_ASCII_CHARS_RO[0]);
    uint32_t i = 0;
#if defined(__AVX2__)
    if (n >= 4u && sizeof(VerinStr) == 24u) {
      const __m256i vbase = _mm256_set1_epi64x((long long)base_val);
      for (; i + 4u <= n; i += 4u) {
        uint32_t w4; memcpy(&w4, p + i, 4);
        __m256i v = _mm256_cvtepu8_epi64(_mm_cvtsi32_si128((int)w4));
        /* v * 24 = (v << 4) + (v << 3) */
        __m256i off = _mm256_add_epi64(_mm256_slli_epi64(v, 4), _mm256_slli_epi64(v, 3));
        _mm256_storeu_si256((__m256i*)(items + i), _mm256_add_epi64(vbase, off));
      }
    }
#endif
    for (; i < n; i++) items[i] = base_val + (uint64_t)p[i] * (uint64_t)sizeof(VerinStr);
  } else {
    uint32_t ascii = s->flags & VERIN_STR_ASCII;
    for (uint32_t i = 0; i < n; i++) items[i] = verin_str_byte1(h, s->ptr + i, ascii);
  }
  return verin_tag_ptr(VERIN_TAG_LIST, l);
}

/* Bet 131: SWAR 8-digit ASCII decimal parser (Lemire/Mula: 1 load + 6 ops, zero per-digit branches!) */
static inline int64_t verin_parse_8digits_swar(const char* p) {
  uint64_t v;
  memcpy(&v, p, 8);
  uint64_t d = v - 0x3030303030303030ULL;
  if (((v + 0x4646464646464646ULL) | d) & 0x8080808080808080ULL) return -1;
  d = ((d & 0x00ff00ff00ff00ffULL) * 10ULL) + ((d >> 8) & 0x00ff00ff00ff00ffULL);
  d = ((d & 0x0000ffff0000ffffULL) * 100ULL) + ((d >> 16) & 0x0000ffff0000ffffULL);
  d = ((d & 0x00000000ffffffffULL) * 10000ULL) + (d >> 32);
  return (int64_t)d;
}

VerinVal verin_str_parse_i64(VerinRtHeader* h, VerinVal sv) {
  VerinStr* s = verin_val_to_sstr(h, sv);
  if (s->len == 0) return VERIN_NULL;
  uint32_t i = 0;
  int neg = 0;
  if (s->ptr[0] == '-') { neg = 1; i = 1; }
  else if (s->ptr[0] == '+') { i = 1; }
  if (i >= s->len) return VERIN_NULL;
  int64_t acc = 0;
  while (i + 8u <= s->len) {
    int64_t chunk = verin_parse_8digits_swar(s->ptr + i);
    if (chunk < 0) return VERIN_NULL;
    acc = acc * 100000000LL + chunk;
    i += 8u;
  }
  for (; i < s->len; i++) {
    unsigned char c = (unsigned char)(s->ptr[i] - '0');
    if (c > 9u) return VERIN_NULL;
    acc = acc * 10 + (int64_t)c;
  }
  return verin_box_f64((double)(neg ? -acc : acc));
}

VerinVal verin_str_parse_u64(VerinRtHeader* h, VerinVal sv) {
  VerinStr* s = verin_val_to_sstr(h, sv);
  if (s->len == 0) return VERIN_NULL;
  uint32_t i = 0;
  uint64_t acc = 0;
  while (i + 8u <= s->len) {
    int64_t chunk = verin_parse_8digits_swar(s->ptr + i);
    if (chunk < 0) return VERIN_NULL;
    acc = acc * 100000000ULL + (uint64_t)chunk;
    i += 8u;
  }
  for (; i < s->len; i++) {
    unsigned char c = (unsigned char)(s->ptr[i] - '0');
    if (c > 9u) return VERIN_NULL;
    acc = acc * 10u + (uint64_t)c;
  }
  return verin_box_f64((double)acc);
}

VerinVal verin_str_parse_f64(VerinRtHeader* h, VerinVal sv) {
  VerinStr* s = verin_val_to_sstr(h, sv);
  if (s->len == 0 || s->len > 127) return VERIN_NULL;
  char tmp[128];
  memcpy(tmp, s->ptr, s->len);
  tmp[s->len] = '\0';
  if ((unsigned char)tmp[0] <= ' ') return VERIN_NULL;
  char* endp = NULL;
  double v = strtod(tmp, &endp);
  if (endp != tmp + s->len || !isfinite(v)) return VERIN_NULL;
  return verin_box_f64(v);
}

static const int8_t VERIN_PARSE_HEX_LUT[256] = {
  -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
  -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
  -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
   0, 1, 2, 3, 4, 5, 6, 7, 8, 9,-1,-1,-1,-1,-1,-1,
  -1,10,11,12,13,14,15,-1,-1,-1,-1,-1,-1,-1,-1,-1,
  -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
  -1,10,11,12,13,14,15,-1,-1,-1,-1,-1,-1,-1,-1,-1,
  -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
  -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
  -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
  -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
  -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
  -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
  -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
  -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
  -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1
};

VerinVal verin_str_parse_hex(VerinRtHeader* h, VerinVal sv) {
  VerinStr* s = verin_val_to_sstr(h, sv);
  if (s->len == 0) return VERIN_NULL;
  uint32_t i = 0;
  if (s->len >= 2 && s->ptr[0] == '0' && (s->ptr[1] == 'x' || s->ptr[1] == 'X')) i = 2;
  if (i >= s->len) return VERIN_NULL;
  uint64_t acc = 0;
  while (i + 4u <= s->len) {
    int8_t d0 = VERIN_PARSE_HEX_LUT[(unsigned char)s->ptr[i]];
    int8_t d1 = VERIN_PARSE_HEX_LUT[(unsigned char)s->ptr[i + 1u]];
    int8_t d2 = VERIN_PARSE_HEX_LUT[(unsigned char)s->ptr[i + 2u]];
    int8_t d3 = VERIN_PARSE_HEX_LUT[(unsigned char)s->ptr[i + 3u]];
    if ((d0 | d1 | d2 | d3) < 0) return VERIN_NULL;
    acc = (acc << 16) | ((uint64_t)d0 << 12) | ((uint64_t)d1 << 8) | ((uint64_t)d2 << 4) | (uint64_t)d3;
    i += 4u;
  }
  for (; i < s->len; i++) {
    int8_t d = VERIN_PARSE_HEX_LUT[(unsigned char)s->ptr[i]];
    if (d < 0) return VERIN_NULL;
    acc = (acc << 4) | (uint64_t)d;
  }
  return verin_box_f64((double)acc);
}

VerinVal verin_str_builder_new(VerinRtHeader* h) {
  VerinVal b = verin_tbuf_new(h, VERIN_ELEM_U8, 0, 64, 0, VERIN_NULL);
  verin_as_tbuf(b)->flags |= VERIN_STR_BUILDER;
  return b;
}

VerinVal verin_str_builder_push(VerinRtHeader* h, VerinVal b, VerinVal sv) {
  if (__builtin_expect(verin_is_tbuf_v(b), 1)) return verin_tbuf_push(h, b, sv);
  if (!verin_is_list_v(b)) return b;
  VerinList* l = verin_as_list(b);
  if (l->len == 0) verin_list_push(h, b, verin_str_lit(h, "", 0));
  l->items[0] = verin_str_append_local(h, l->items[0], sv);
  return b;
}

VerinVal verin_str_builder_push_byte(VerinRtHeader* h, VerinVal b, int32_t ch) {
  if (__builtin_expect(verin_is_tbuf_v(b), 1)) return verin_tbuf_push_byte(h, b, ch);
  char c = (char)(ch & 0xFF);
  return verin_str_builder_push(h, b, verin_str_lit(h, &c, 1));
}

VerinVal verin_str_builder_push_int(VerinRtHeader* h, VerinVal b, double v) {
  int64_t iv = (int64_t)v;
  if (__builtin_expect(verin_is_tbuf_v(b), 1)) {
    VerinTypedBuf* tb = verin_as_tbuf(b);
    if (__builtin_expect(tb->len + 24u > tb->cap || (tb->flags & VERIN_TBUF_SLICE), 0)) {
      verin_tbuf_grow(h, tb, tb->len + 24u);
    }
    char* start = (char*)(tb->data + tb->len);
    char* end = verin_fmt_i64_to(start, iv);
    tb->len += (uint32_t)(end - start);
    return b;
  }
  char tmp[24];
  char* end = verin_fmt_i64_to(tmp, iv);
  return verin_str_builder_push(h, b, verin_str_lit(h, tmp, (uint32_t)(end - tmp)));
}

VerinVal verin_str_builder_push_slice(VerinRtHeader* h, VerinVal b, VerinVal sv, int32_t lo, int32_t hi) {
  if (__builtin_expect(verin_is_tbuf_v(b) && verin_is_str(sv), 1)) {
    VerinTypedBuf* tb = verin_as_tbuf(b);
    if (__builtin_expect((tb->flags & VERIN_STR_BUILDER) != 0, 1)) {
      VerinStr* s = verin_as_str(sv);
      int32_t n = (int32_t)s->len;
      if (lo < 0) lo += n;
      if (lo < 0) lo = 0;
      if (lo > n) lo = n;
      if (hi < 0) hi += n;
      if (hi < 0) hi = 0;
      if (hi > n) hi = n;
      if (hi <= lo) return b;
      uint32_t slen = (uint32_t)(hi - lo);
      if (__builtin_expect(tb->len + slen > tb->cap || (tb->flags & VERIN_TBUF_SLICE), 0)) {
        verin_tbuf_grow(h, tb, tb->len + slen);
      }
      memcpy(tb->data + tb->len, s->ptr + lo, slen);
      tb->len += slen;
      return b;
    }
  }
  if (verin_is_list_v(b)) return verin_list_push(h, b, verin_str_slice3(h, sv, lo, hi));
  return verin_tbuf_push(h, b, verin_str_slice3(h, sv, lo, hi));
}

VerinVal verin_str_builder_push_hex(VerinRtHeader* h, VerinVal b, double v) {
  static const char HEX[] = "0123456789abcdef";
  char tmp[24];
  char rev[24];
  uint64_t uv = (uint64_t)(int64_t)v;
  uint32_t rlen = 0;
  do {
    rev[rlen++] = HEX[uv & 15u];
    uv >>= 4;
  } while (uv != 0);
  uint32_t len = 0;
  while (rlen > 0) tmp[len++] = rev[--rlen];
  if (__builtin_expect(verin_is_tbuf_v(b), 1)) {
    VerinTypedBuf* tb = verin_as_tbuf(b);
    if (__builtin_expect(tb->len + len > tb->cap || (tb->flags & VERIN_TBUF_SLICE), 0)) {
      verin_tbuf_grow(h, tb, tb->len + len);
    }
    memcpy(tb->data + tb->len, tmp, len);
    tb->len += len;
    return b;
  }
  return verin_str_builder_push(h, b, verin_str_lit(h, tmp, len));
}

VerinVal verin_str_builder_str(VerinRtHeader* h, VerinVal b) {
  if (__builtin_expect(verin_is_tbuf_v(b), 1)) return verin_tbuf_to_str(h, b);
  if (!verin_is_list_v(b)) return verin_to_str(h, b);
  VerinList* l = verin_as_list(b);
  return l->len > 0 ? l->items[0] : verin_str_lit(h, "", 0);
}

static int verin_s2_method_call(VerinRtHeader* h, const char* fn, uint32_t fn_len, VerinVal target, VerinList* args, VerinVal* out);

static VerinVal verin_list_uniq_core(VerinRtHeader* h, VerinList* l, VerinList* keys) {
  uint32_t len = l->len;
  if (len == 0u) return verin_list_new(h);
  if (len <= 16u) {
    VerinVal seen = keys ? verin_list_new(h) : VERIN_NULL;
    VerinVal out = verin_list_new(h);
    for (uint32_t i = 0; i < len; i++) {
      VerinVal k = keys ? (i < keys->len ? keys->items[i] : VERIN_NULL) : l->items[i];
      if (!verin_val_has(h, keys ? seen : out, k)) {
        if (keys) verin_list_push(h, seen, k);
        verin_list_push(h, out, l->items[i]);
      }
    }
    return out;
  }
  /* O(N) SIMD SwissTable (16-way SSE2 / WASM SIMD128 control-byte group probing) */
  uint32_t cap = 32u;
  while (cap < len * 2u) cap <<= 1;
  uint32_t mask = cap - 1u;
  size_t list_sz = (sizeof(VerinList) + 7u) & ~7u;
  size_t out_sz = sizeof(VerinVal) * (size_t)len;
  size_t vals_sz = sizeof(VerinVal) * (size_t)cap;
  size_t ctrl_sz = (size_t)cap + 16u;
  uint8_t* mem = (uint8_t*)verin_arena_alloc(&h->arena, list_sz + out_sz + vals_sz + ctrl_sz);
  VerinList* o = (VerinList*)mem;
  VerinVal* dst = (VerinVal*)(mem + list_sz);
  VerinVal* vals = (VerinVal*)(mem + list_sz + out_sz);
  uint8_t* ctrl = mem + list_sz + out_sz + vals_sz;
  memset(ctrl, 0, ctrl_sz);
  uint32_t out_n = 0;
#if defined(__SSE2__)
  const __m128i vzero = _mm_setzero_si128();
#elif defined(__wasm_simd128__)
  const v128_t vzero = wasm_i8x16_splat(0);
#endif
  for (uint32_t i = 0; i < len; i++) {
    VerinVal k = keys ? (i < keys->len ? keys->items[i] : VERIN_NULL) : l->items[i];
    if (verin_is_num(k)) {
      double d; memcpy(&d, &k, sizeof(d));
      if (isnan(d)) { dst[out_n++] = l->items[i]; continue; }
    }
    uint64_t hv;
    if (verin_is_str(k)) {
      uint32_t sh = verin_str_hash(verin_as_str(k));
      hv = ((uint64_t)sh * 0x9e3779b97f4a7c15ULL) ^ ((uint64_t)sh << 32);
    } else {
      uint64_t norm = (verin_is_num(k) && (k & 0x7fffffffffffffffULL) == 0ULL) ? 0ULL : k;
      hv = (norm ^ (norm >> 30)) * 0xbf58476d1ce4e5b9ULL;
      hv = (hv ^ (hv >> 27)) * 0x94d049bb133111ebULL;
      hv ^= hv >> 31;
    }
    uint8_t tag = (uint8_t)(0x80u | ((hv >> 57) & 0x7fu));
    uint32_t g = (uint32_t)hv & mask;
#if defined(__SSE2__)
    const __m128i vtag = _mm_set1_epi8((char)tag);
#elif defined(__wasm_simd128__)
    const v128_t vtag = wasm_i8x16_splat((int8_t)tag);
#endif
    for (;;) {
      uint32_t mm, em;
#if defined(__SSE2__)
      __m128i grp = _mm_loadu_si128((const __m128i*)(ctrl + g));
      mm = (uint32_t)_mm_movemask_epi8(_mm_cmpeq_epi8(grp, vtag));
      em = (uint32_t)_mm_movemask_epi8(_mm_cmpeq_epi8(grp, vzero));
#elif defined(__wasm_simd128__)
      v128_t grp = wasm_v128_load(ctrl + g);
      mm = (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(grp, vtag));
      em = (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(grp, vzero));
#else
      mm = 0u; em = 0u;
      for (uint32_t b = 0; b < 16u; b++) {
        uint8_t cb = ctrl[g + b];
        if (cb == tag) mm |= (1u << b);
        else if (cb == 0u) em |= (1u << b);
      }
#endif
      int dup = 0;
      while (mm) {
        uint32_t b = (uint32_t)__builtin_ctz(mm);
        uint32_t slot = (g + b) & mask;
        if (verin_val_eq(vals[slot], k)) { dup = 1; break; }
        mm &= mm - 1u;
      }
      if (dup) break;
      if (em) {
        uint32_t b = (uint32_t)__builtin_ctz(em);
        uint32_t slot = (g + b) & mask;
        ctrl[slot] = tag;
        if (slot < 16u) ctrl[cap + slot] = tag;
        vals[slot] = k;
        dst[out_n++] = l->items[i];
        break;
      }
      g = (g + 16u) & mask;
    }
  }
  o->rc = 1; o->len = out_n; o->cap = len; o->flags = VERIN_STR_ARENA; o->items = dst;
  return verin_tag_ptr(VERIN_TAG_LIST, o);
}

VerinVal verin_method_call(VerinRtHeader* h, const char* fn, uint32_t fn_len, VerinVal target, VerinVal args_list) {
  VerinList* args = verin_is_list_v(args_list) ? verin_as_list(args_list) : NULL;
  VerinVal s2_out = VERIN_NULL;
  if (verin_s2_method_call(h, fn, fn_len, target, args, &s2_out)) return s2_out;
  uint32_t n = args ? args->len : 0;
  VerinVal a0 = n > 0 ? args->items[0] : VERIN_NULL;
  VerinVal a1 = n > 1 ? args->items[1] : VERIN_NULL;

  if (fn_len == 5 && memcmp(fn, "lower", 5) == 0) return verin_str_lower(h, target);
  if (fn_len == 5 && memcmp(fn, "upper", 5) == 0) return verin_str_upper(h, target);
  if (fn_len == 7 && memcmp(fn, "replace", 7) == 0) return verin_str_replace(h, target, a0, a1);
  if (fn_len == 6 && memcmp(fn, "before", 6) == 0) return verin_str_before(h, target, a0);
  if (fn_len == 5 && memcmp(fn, "after", 5) == 0) return verin_str_after(h, target, a0);
  if ((fn_len == 9 && memcmp(fn, "uriEncode", 9) == 0) || (fn_len == 10 && memcmp(fn, "uri.encode", 10) == 0)) return verin_str_uri_encode(h, target);
  if ((fn_len == 9 && memcmp(fn, "uriDecode", 9) == 0) || (fn_len == 10 && memcmp(fn, "uri.decode", 10) == 0)) return verin_str_uri_decode(h, target);
  if (fn_len == 5 && memcmp(fn, "isInt", 5) == 0) return verin_str_is_int(h, target) ? VERIN_TRUE : VERIN_FALSE;
  if (fn_len == 4 && memcmp(fn, "join", 4) == 0) return verin_list_join(h, target, a0);
  if (fn_len == 7 && memcmp(fn, "reverse", 7) == 0) return verin_list_reverse(h, target);
  if (fn_len == 4 && memcmp(fn, "keys", 4) == 0) return verin_rec_keys(h, target);
  if (fn_len == 6 && memcmp(fn, "values", 6) == 0) return verin_rec_values(h, target);
  if (fn_len == 7 && memcmp(fn, "entries", 7) == 0) return verin_rec_entries(h, target);
  if (fn_len == 7 && memcmp(fn, "matches", 7) == 0) return verin_str_matches(h, target, a0) ? VERIN_TRUE : VERIN_FALSE;
  if ((fn_len == 4 && memcmp(fn, "take", 4) == 0) || (fn_len == 4 && memcmp(fn, "head", 4) == 0)) {
    int32_t k = n > 0 ? verin_unbox_i32(a0) : 10;
    return verin_str_slice3(h, target, 0, k);
  }
  if (fn_len == 4 && memcmp(fn, "tail", 4) == 0) {
    int32_t k = n > 0 ? verin_unbox_i32(a0) : 10;
    int32_t len = verin_val_len(target);
    int32_t start = len - k;
    if (start < 0) start = 0;
    return verin_str_slice2(h, target, start);
  }
  if (fn_len == 5 && memcmp(fn, "first", 5) == 0) {
    if (n > 0) return verin_str_slice3(h, target, 0, verin_unbox_i32(a0));
    if (verin_is_list_v(target)) {
      VerinList* l = verin_as_list(target);
      return l->len > 0 ? l->items[0] : VERIN_NULL;
    }
    if (verin_is_str(target)) {
      VerinStr* s = verin_as_str(target);
      return s->len > 0 ? verin_str_byte1(h, s->ptr, s->flags & VERIN_STR_ASCII) : VERIN_NULL;
    }
    return VERIN_NULL;
  }
  if (fn_len == 4 && memcmp(fn, "last", 4) == 0) {
    if (n > 0) {
      int32_t k = verin_unbox_i32(a0);
      int32_t len = verin_val_len(target);
      int32_t start = len - k;
      if (start < 0) start = 0;
      return verin_str_slice2(h, target, start);
    }
    if (verin_is_list_v(target)) {
      VerinList* l = verin_as_list(target);
      return l->len > 0 ? l->items[l->len - 1] : VERIN_NULL;
    }
    if (verin_is_str(target)) {
      VerinStr* s = verin_as_str(target);
      return s->len > 0 ? verin_str_byte1(h, s->ptr + s->len - 1, s->flags & VERIN_STR_ASCII) : VERIN_NULL;
    }
    return VERIN_NULL;
  }
  if ((fn_len == 4 && memcmp(fn, "drop", 4) == 0) || (fn_len == 4 && memcmp(fn, "skip", 4) == 0)) {
    int32_t k = n > 0 ? verin_unbox_i32(a0) : 0;
    return verin_str_slice2(h, target, k);
  }
  if ((fn_len == 3 && memcmp(fn, "sum", 3) == 0) || (fn_len == 3 && memcmp(fn, "avg", 3) == 0) || (fn_len == 4 && memcmp(fn, "mean", 4) == 0)) {
    bool is_avg = fn_len == 4 || fn[0] == 'a';
    if (verin_is_tbuf_v(target)) {
      VerinTypedBuf* tb = verin_as_tbuf(target);
      uint32_t len = tb->len;
      if (len == 0u) return is_avg ? VERIN_NULL : verin_box_f64(0.0);
      double tot = 0.0;
      uint32_t i = 0;
      if (tb->elem_kind == VERIN_ELEM_F64) {
        const double* dp = (const double*)tb->data;
#if defined(__AVX2__)
        if (len >= 4u) {
          __m256d acc = _mm256_setzero_pd();
          for (; i + 4u <= len; i += 4u) acc = _mm256_add_pd(acc, _mm256_loadu_pd(dp + i));
          double tmp[4]; _mm256_storeu_pd(tmp, acc);
          tot = (tmp[0] + tmp[1]) + (tmp[2] + tmp[3]);
        }
#elif defined(__SSE2__)
        if (len >= 2u) {
          __m128d acc = _mm_setzero_pd();
          for (; i + 2u <= len; i += 2u) acc = _mm_add_pd(acc, _mm_loadu_pd(dp + i));
          double tmp[2]; _mm_storeu_pd(tmp, acc);
          tot = tmp[0] + tmp[1];
        }
#elif defined(__wasm_simd128__)
        if (len >= 2u) {
          v128_t acc = wasm_f64x2_splat(0.0);
          for (; i + 2u <= len; i += 2u) acc = wasm_f64x2_add(acc, wasm_v128_load(dp + i));
          tot = wasm_f64x2_extract_lane(acc, 0) + wasm_f64x2_extract_lane(acc, 1);
        }
#endif
        for (; i < len; i++) tot += dp[i];
      } else if (tb->elem_kind == VERIN_ELEM_I32) {
        const int32_t* dp = (const int32_t*)tb->data;
        int64_t s64 = 0;
#if defined(__AVX2__)
        if (len >= 8u) {
          __m256i acc0 = _mm256_setzero_si256();
          __m256i acc1 = _mm256_setzero_si256();
          for (; i + 8u <= len; i += 8u) {
            __m128i lo = _mm_loadu_si128((const __m128i*)(dp + i));
            __m128i hi = _mm_loadu_si128((const __m128i*)(dp + i + 4u));
            acc0 = _mm256_add_epi64(acc0, _mm256_cvtepi32_epi64(lo));
            acc1 = _mm256_add_epi64(acc1, _mm256_cvtepi32_epi64(hi));
          }
          __m256i acc = _mm256_add_epi64(acc0, acc1);
          int64_t tmp[4]; _mm256_storeu_si256((__m256i*)tmp, acc);
          s64 = tmp[0] + tmp[1] + tmp[2] + tmp[3];
        }
#elif defined(__wasm_simd128__)
        if (len >= 4u) {
          v128_t acc = wasm_i64x2_splat(0);
          for (; i + 4u <= len; i += 4u) {
            v128_t v = wasm_v128_load(dp + i);
            acc = wasm_i64x2_add(acc, wasm_i64x2_extend_low_i32x4(v));
            acc = wasm_i64x2_add(acc, wasm_i64x2_extend_high_i32x4(v));
          }
          s64 = wasm_i64x2_extract_lane(acc, 0) + wasm_i64x2_extract_lane(acc, 1);
        }
#endif
        for (; i < len; i++) s64 += (int64_t)dp[i];
        tot = (double)s64;
      } else if (tb->elem_kind == VERIN_ELEM_U32) {
        const uint32_t* dp = (const uint32_t*)tb->data;
        uint64_t s64 = 0;
#if defined(__AVX2__)
        if (len >= 8u) {
          __m256i acc0 = _mm256_setzero_si256();
          __m256i acc1 = _mm256_setzero_si256();
          for (; i + 8u <= len; i += 8u) {
            __m128i lo = _mm_loadu_si128((const __m128i*)(dp + i));
            __m128i hi = _mm_loadu_si128((const __m128i*)(dp + i + 4u));
            acc0 = _mm256_add_epi64(acc0, _mm256_cvtepu32_epi64(lo));
            acc1 = _mm256_add_epi64(acc1, _mm256_cvtepu32_epi64(hi));
          }
          __m256i acc = _mm256_add_epi64(acc0, acc1);
          uint64_t tmp[4]; _mm256_storeu_si256((__m256i*)tmp, acc);
          s64 = tmp[0] + tmp[1] + tmp[2] + tmp[3];
        }
#elif defined(__wasm_simd128__)
        if (len >= 4u) {
          v128_t acc = wasm_i64x2_splat(0);
          for (; i + 4u <= len; i += 4u) {
            v128_t v = wasm_v128_load(dp + i);
            acc = wasm_i64x2_add(acc, wasm_u64x2_extend_low_u32x4(v));
            acc = wasm_i64x2_add(acc, wasm_u64x2_extend_high_u32x4(v));
          }
          s64 = (uint64_t)wasm_i64x2_extract_lane(acc, 0) + (uint64_t)wasm_i64x2_extract_lane(acc, 1);
        }
#endif
        for (; i < len; i++) s64 += (uint64_t)dp[i];
        tot = (double)s64;
      } else if (tb->elem_kind == VERIN_ELEM_U8) {
        const uint8_t* dp = tb->data;
        uint64_t s64 = 0;
#if defined(__AVX2__)
        if (len >= 32u) {
          __m256i v0 = _mm256_setzero_si256();
          __m256i acc = _mm256_setzero_si256();
          for (; i + 32u <= len; i += 32u) {
            acc = _mm256_add_epi64(acc, _mm256_sad_epu8(_mm256_loadu_si256((const __m256i*)(dp + i)), v0));
          }
          uint64_t tmp[4]; _mm256_storeu_si256((__m256i*)tmp, acc);
          s64 = tmp[0] + tmp[1] + tmp[2] + tmp[3];
        }
#elif defined(__SSE2__)
        if (len >= 16u) {
          __m128i v0 = _mm_setzero_si128();
          __m128i acc = _mm_setzero_si128();
          for (; i + 16u <= len; i += 16u) {
            acc = _mm_add_epi64(acc, _mm_sad_epu8(_mm_loadu_si128((const __m128i*)(dp + i)), v0));
          }
          uint64_t tmp[2]; _mm_storeu_si128((__m128i*)tmp, acc);
          s64 = tmp[0] + tmp[1];
        }
#elif defined(__wasm_simd128__)
        if (len >= 16u) {
          v128_t acc = wasm_i32x4_splat(0);
          for (; i + 16u <= len; i += 16u) {
            v128_t p16 = wasm_u16x8_extadd_pairwise_u8x16(wasm_v128_load(dp + i));
            acc = wasm_i32x4_add(acc, wasm_u32x4_extadd_pairwise_u16x8(p16));
          }
          s64 = (uint64_t)(uint32_t)wasm_i32x4_extract_lane(acc, 0) +
                (uint64_t)(uint32_t)wasm_i32x4_extract_lane(acc, 1) +
                (uint64_t)(uint32_t)wasm_i32x4_extract_lane(acc, 2) +
                (uint64_t)(uint32_t)wasm_i32x4_extract_lane(acc, 3);
        }
#endif
        for (; i < len; i++) s64 += (uint64_t)dp[i];
        tot = (double)s64;
      } else if (tb->elem_kind == VERIN_ELEM_F32) {
        const float* dp = (const float*)tb->data;
#if defined(__AVX2__)
        if (len >= 8u) {
          __m256d acc0 = _mm256_setzero_pd();
          __m256d acc1 = _mm256_setzero_pd();
          for (; i + 8u <= len; i += 8u) {
            acc0 = _mm256_add_pd(acc0, _mm256_cvtps_pd(_mm_loadu_ps(dp + i)));
            acc1 = _mm256_add_pd(acc1, _mm256_cvtps_pd(_mm_loadu_ps(dp + i + 4u)));
          }
          double tmp[4]; _mm256_storeu_pd(tmp, _mm256_add_pd(acc0, acc1));
          tot = (tmp[0] + tmp[1]) + (tmp[2] + tmp[3]);
        }
#elif defined(__SSE2__)
        if (len >= 4u) {
          __m128d acc0 = _mm_setzero_pd();
          __m128d acc1 = _mm_setzero_pd();
          for (; i + 4u <= len; i += 4u) {
            __m128 v = _mm_loadu_ps(dp + i);
            acc0 = _mm_add_pd(acc0, _mm_cvtps_pd(v));
            acc1 = _mm_add_pd(acc1, _mm_cvtps_pd(_mm_movehl_ps(v, v)));
          }
          double tmp[2]; _mm_storeu_pd(tmp, _mm_add_pd(acc0, acc1));
          tot = tmp[0] + tmp[1];
        }
#elif defined(__wasm_simd128__)
        if (len >= 4u) {
          v128_t acc0 = wasm_f64x2_splat(0.0);
          v128_t acc1 = wasm_f64x2_splat(0.0);
          for (; i + 4u <= len; i += 4u) {
            v128_t v = wasm_v128_load(dp + i);
            acc0 = wasm_f64x2_add(acc0, wasm_f64x2_promote_low_f32x4(v));
            acc1 = wasm_f64x2_add(acc1, wasm_f64x2_promote_low_f32x4(wasm_i32x4_shuffle(v, v, 2, 3, 2, 3)));
          }
          v128_t s = wasm_f64x2_add(acc0, acc1);
          tot = wasm_f64x2_extract_lane(s, 0) + wasm_f64x2_extract_lane(s, 1);
        }
#endif
        for (; i < len; i++) tot += (double)dp[i];
      } else {
        for (; i < len; i++) tot += verin_unbox_f64(verin_tbuf_read_elem(tb, i));
      }
      return verin_box_f64(is_avg ? (tot / (double)len) : tot);
    }
    if (verin_is_list_v(target)) {
      VerinList* l = verin_as_list(target);
      if (is_avg && l->len == 0) return VERIN_NULL;
      double tot = 0.0;
      VerinStr* fld = n > 0 ? verin_val_to_sstr(h, a0) : NULL;
      if (!fld) {
        uint32_t i = 0, len = l->len;
        const VerinVal* items = l->items;
#if defined(__AVX2__)
        if (len >= 4u) {
          const __m256i exp_mask = _mm256_set1_epi64x(0x7ff0000000000000LL);
          __m256d acc = _mm256_setzero_pd();
          for (; i + 4u <= len; i += 4u) {
            __m256i v = _mm256_loadu_si256((const __m256i*)(items + i));
            __m256i nonfin = _mm256_cmpeq_epi64(_mm256_and_si256(v, exp_mask), exp_mask);
            if (__builtin_expect(_mm256_movemask_epi8(nonfin) == 0, 1)) {
              acc = _mm256_add_pd(acc, _mm256_castsi256_pd(v));
            } else {
              for (uint32_t k = 0; k < 4u; k++) {
                double d = verin_unbox_f64(items[i + k]);
                if (isfinite(d)) tot += d;
              }
            }
          }
          double tmp[4]; _mm256_storeu_pd(tmp, acc);
          tot += (tmp[0] + tmp[1]) + (tmp[2] + tmp[3]);
        }
#elif defined(__wasm_simd128__)
        if (len >= 2u) {
          const v128_t exp_mask = wasm_i64x2_splat(0x7ff0000000000000LL);
          v128_t acc = wasm_f64x2_splat(0.0);
          for (; i + 2u <= len; i += 2u) {
            v128_t v = wasm_v128_load(items + i);
            if (__builtin_expect(!wasm_v128_any_true(wasm_i64x2_eq(wasm_v128_and(v, exp_mask), exp_mask)), 1)) {
              acc = wasm_f64x2_add(acc, v);
            } else {
              for (uint32_t k = 0; k < 2u; k++) {
                double d = verin_unbox_f64(items[i + k]);
                if (isfinite(d)) tot += d;
              }
            }
          }
          tot += wasm_f64x2_extract_lane(acc, 0) + wasm_f64x2_extract_lane(acc, 1);
        }
#endif
        for (; i < len; i++) {
          double d = verin_unbox_f64(items[i]);
          if (isfinite(d)) tot += d;
        }
      } else {
        for (uint32_t i = 0; i < l->len; i++) {
          VerinVal it = verin_get_prop_lit(h, l->items[i], fld->ptr, fld->len);
          double d = verin_unbox_f64(it);
          if (isfinite(d)) tot += d;
        }
      }
      return verin_box_f64(is_avg ? (tot / (double)l->len) : tot);
    }
  }
  if ((fn_len == 3 && memcmp(fn, "min", 3) == 0) || (fn_len == 3 && memcmp(fn, "max", 3) == 0)) {
    bool is_max = fn[1] == 'a';
    if (verin_is_tbuf_v(target)) {
      VerinTypedBuf* tb = verin_as_tbuf(target);
      uint32_t len = tb->len;
      if (len == 0u) return VERIN_NULL;
      if (tb->elem_kind == VERIN_ELEM_F64) {
        const double* dp = (const double*)tb->data;
        double best = dp[0];
        uint32_t i = 1;
#if defined(__AVX2__)
        if (len >= 4u) {
          __m256d vb = _mm256_loadu_pd(dp);
          for (i = 4u; i + 4u <= len; i += 4u) {
            __m256d v = _mm256_loadu_pd(dp + i);
            vb = is_max ? _mm256_max_pd(vb, v) : _mm256_min_pd(vb, v);
          }
          double tmp[4]; _mm256_storeu_pd(tmp, vb);
          best = tmp[0];
          for (int k = 1; k < 4; k++) if (is_max ? (tmp[k] > best) : (tmp[k] < best)) best = tmp[k];
        }
#elif defined(__SSE2__)
        if (len >= 2u) {
          __m128d vb = _mm_loadu_pd(dp);
          for (i = 2u; i + 2u <= len; i += 2u) {
            __m128d v = _mm_loadu_pd(dp + i);
            vb = is_max ? _mm_max_pd(vb, v) : _mm_min_pd(vb, v);
          }
          double tmp[2]; _mm_storeu_pd(tmp, vb);
          best = (is_max ? (tmp[1] > tmp[0]) : (tmp[1] < tmp[0])) ? tmp[1] : tmp[0];
        }
#elif defined(__wasm_simd128__)
        if (len >= 2u) {
          v128_t vb = wasm_v128_load(dp);
          for (i = 2u; i + 2u <= len; i += 2u) {
            v128_t v = wasm_v128_load(dp + i);
            vb = is_max ? wasm_f64x2_pmax(vb, v) : wasm_f64x2_pmin(vb, v);
          }
          double a = wasm_f64x2_extract_lane(vb, 0), b = wasm_f64x2_extract_lane(vb, 1);
          best = (is_max ? (b > a) : (b < a)) ? b : a;
        }
#endif
        for (; i < len; i++) if (is_max ? (dp[i] > best) : (dp[i] < best)) best = dp[i];
        return verin_box_f64(best);
      }
      if (tb->elem_kind == VERIN_ELEM_F32) {
        const float* dp = (const float*)tb->data;
        float best = dp[0];
        uint32_t i = 1;
#if defined(__AVX2__)
        if (len >= 8u) {
          __m256 vb = _mm256_loadu_ps(dp);
          for (i = 8u; i + 8u <= len; i += 8u) {
            __m256 v = _mm256_loadu_ps(dp + i);
            vb = is_max ? _mm256_max_ps(vb, v) : _mm256_min_ps(vb, v);
          }
          float tmp[8]; _mm256_storeu_ps(tmp, vb);
          best = tmp[0];
          for (int k = 1; k < 8; k++) if (is_max ? (tmp[k] > best) : (tmp[k] < best)) best = tmp[k];
        }
#elif defined(__SSE2__)
        if (len >= 4u) {
          __m128 vb = _mm_loadu_ps(dp);
          for (i = 4u; i + 4u <= len; i += 4u) {
            __m128 v = _mm_loadu_ps(dp + i);
            vb = is_max ? _mm_max_ps(vb, v) : _mm_min_ps(vb, v);
          }
          float tmp[4]; _mm_storeu_ps(tmp, vb);
          best = tmp[0];
          for (int k = 1; k < 4; k++) if (is_max ? (tmp[k] > best) : (tmp[k] < best)) best = tmp[k];
        }
#elif defined(__wasm_simd128__)
        if (len >= 4u) {
          v128_t vb = wasm_v128_load(dp);
          for (i = 4u; i + 4u <= len; i += 4u) {
            v128_t v = wasm_v128_load(dp + i);
            vb = is_max ? wasm_f32x4_pmax(vb, v) : wasm_f32x4_pmin(vb, v);
          }
          float tmp[4]; wasm_v128_store(tmp, vb);
          best = tmp[0];
          for (int k = 1; k < 4; k++) if (is_max ? (tmp[k] > best) : (tmp[k] < best)) best = tmp[k];
        }
#endif
        for (; i < len; i++) if (is_max ? (dp[i] > best) : (dp[i] < best)) best = dp[i];
        return verin_box_f64((double)best);
      }
      if (tb->elem_kind == VERIN_ELEM_I32) {
        const int32_t* dp = (const int32_t*)tb->data;
        int32_t best = dp[0];
        uint32_t i = 1;
#if defined(__AVX2__)
        if (len >= 8u) {
          __m256i vb = _mm256_loadu_si256((const __m256i*)dp);
          for (i = 8u; i + 8u <= len; i += 8u) {
            __m256i v = _mm256_loadu_si256((const __m256i*)(dp + i));
            vb = is_max ? _mm256_max_epi32(vb, v) : _mm256_min_epi32(vb, v);
          }
          int32_t tmp[8]; _mm256_storeu_si256((__m256i*)tmp, vb);
          best = tmp[0];
          for (int k = 1; k < 8; k++) if (is_max ? (tmp[k] > best) : (tmp[k] < best)) best = tmp[k];
        }
#elif defined(__SSE4_1__)
        if (len >= 4u) {
          __m128i vb = _mm_loadu_si128((const __m128i*)dp);
          for (i = 4u; i + 4u <= len; i += 4u) {
            __m128i v = _mm_loadu_si128((const __m128i*)(dp + i));
            vb = is_max ? _mm_max_epi32(vb, v) : _mm_min_epi32(vb, v);
          }
          int32_t tmp[4]; _mm_storeu_si128((__m128i*)tmp, vb);
          best = tmp[0];
          for (int k = 1; k < 4; k++) if (is_max ? (tmp[k] > best) : (tmp[k] < best)) best = tmp[k];
        }
#elif defined(__wasm_simd128__)
        if (len >= 4u) {
          v128_t vb = wasm_v128_load(dp);
          for (i = 4u; i + 4u <= len; i += 4u) {
            v128_t v = wasm_v128_load(dp + i);
            vb = is_max ? wasm_i32x4_max(vb, v) : wasm_i32x4_min(vb, v);
          }
          int32_t tmp[4]; wasm_v128_store(tmp, vb);
          best = tmp[0];
          for (int k = 1; k < 4; k++) if (is_max ? (tmp[k] > best) : (tmp[k] < best)) best = tmp[k];
        }
#endif
        for (; i < len; i++) if (is_max ? (dp[i] > best) : (dp[i] < best)) best = dp[i];
        return verin_box_f64((double)best);
      }
      if (tb->elem_kind == VERIN_ELEM_U32) {
        const uint32_t* dp = (const uint32_t*)tb->data;
        uint32_t best = dp[0];
        uint32_t i = 1;
#if defined(__AVX2__)
        if (len >= 8u) {
          __m256i vb = _mm256_loadu_si256((const __m256i*)dp);
          for (i = 8u; i + 8u <= len; i += 8u) {
            __m256i v = _mm256_loadu_si256((const __m256i*)(dp + i));
            vb = is_max ? _mm256_max_epu32(vb, v) : _mm256_min_epu32(vb, v);
          }
          uint32_t tmp[8]; _mm256_storeu_si256((__m256i*)tmp, vb);
          best = tmp[0];
          for (int k = 1; k < 8; k++) if (is_max ? (tmp[k] > best) : (tmp[k] < best)) best = tmp[k];
        }
#elif defined(__SSE4_1__)
        if (len >= 4u) {
          __m128i vb = _mm_loadu_si128((const __m128i*)dp);
          for (i = 4u; i + 4u <= len; i += 4u) {
            __m128i v = _mm_loadu_si128((const __m128i*)(dp + i));
            vb = is_max ? _mm_max_epu32(vb, v) : _mm_min_epu32(vb, v);
          }
          uint32_t tmp[4]; _mm_storeu_si128((__m128i*)tmp, vb);
          best = tmp[0];
          for (int k = 1; k < 4; k++) if (is_max ? (tmp[k] > best) : (tmp[k] < best)) best = tmp[k];
        }
#elif defined(__wasm_simd128__)
        if (len >= 4u) {
          v128_t vb = wasm_v128_load(dp);
          for (i = 4u; i + 4u <= len; i += 4u) {
            v128_t v = wasm_v128_load(dp + i);
            vb = is_max ? wasm_u32x4_max(vb, v) : wasm_u32x4_min(vb, v);
          }
          uint32_t tmp[4]; wasm_v128_store(tmp, vb);
          best = tmp[0];
          for (int k = 1; k < 4; k++) if (is_max ? (tmp[k] > best) : (tmp[k] < best)) best = tmp[k];
        }
#endif
        for (; i < len; i++) if (is_max ? (dp[i] > best) : (dp[i] < best)) best = dp[i];
        return verin_box_f64((double)best);
      }
      if (tb->elem_kind == VERIN_ELEM_U8) {
        const uint8_t* dp = tb->data;
        uint8_t best = dp[0];
        uint32_t i = 1;
#if defined(__AVX2__)
        if (len >= 32u) {
          __m256i vb = _mm256_loadu_si256((const __m256i*)dp);
          for (i = 32u; i + 32u <= len; i += 32u) {
            __m256i v = _mm256_loadu_si256((const __m256i*)(dp + i));
            vb = is_max ? _mm256_max_epu8(vb, v) : _mm256_min_epu8(vb, v);
          }
          __m128i lo = _mm256_castsi256_si128(vb);
          __m128i hi = _mm256_extracti128_si256(vb, 1);
          __m128i m = is_max ? _mm_max_epu8(lo, hi) : _mm_min_epu8(lo, hi);
          m = is_max ? _mm_max_epu8(m, _mm_srli_si128(m, 8)) : _mm_min_epu8(m, _mm_srli_si128(m, 8));
          m = is_max ? _mm_max_epu8(m, _mm_srli_si128(m, 4)) : _mm_min_epu8(m, _mm_srli_si128(m, 4));
          m = is_max ? _mm_max_epu8(m, _mm_srli_si128(m, 2)) : _mm_min_epu8(m, _mm_srli_si128(m, 2));
          m = is_max ? _mm_max_epu8(m, _mm_srli_si128(m, 1)) : _mm_min_epu8(m, _mm_srli_si128(m, 1));
          best = (uint8_t)_mm_cvtsi128_si32(m);
        }
#elif defined(__SSE2__)
        if (len >= 16u) {
          __m128i m = _mm_loadu_si128((const __m128i*)dp);
          for (i = 16u; i + 16u <= len; i += 16u) {
            __m128i v = _mm_loadu_si128((const __m128i*)(dp + i));
            m = is_max ? _mm_max_epu8(m, v) : _mm_min_epu8(m, v);
          }
          m = is_max ? _mm_max_epu8(m, _mm_srli_si128(m, 8)) : _mm_min_epu8(m, _mm_srli_si128(m, 8));
          m = is_max ? _mm_max_epu8(m, _mm_srli_si128(m, 4)) : _mm_min_epu8(m, _mm_srli_si128(m, 4));
          m = is_max ? _mm_max_epu8(m, _mm_srli_si128(m, 2)) : _mm_min_epu8(m, _mm_srli_si128(m, 2));
          m = is_max ? _mm_max_epu8(m, _mm_srli_si128(m, 1)) : _mm_min_epu8(m, _mm_srli_si128(m, 1));
          best = (uint8_t)_mm_cvtsi128_si32(m);
        }
#elif defined(__wasm_simd128__)
        if (len >= 16u) {
          v128_t vb = wasm_v128_load(dp);
          for (i = 16u; i + 16u <= len; i += 16u) {
            v128_t v = wasm_v128_load(dp + i);
            vb = is_max ? wasm_u8x16_max(vb, v) : wasm_u8x16_min(vb, v);
          }
          uint8_t tmp[16]; wasm_v128_store(tmp, vb);
          best = tmp[0];
          for (int k = 1; k < 16; k++) if (is_max ? (tmp[k] > best) : (tmp[k] < best)) best = tmp[k];
        }
#endif
        for (; i < len; i++) if (is_max ? (dp[i] > best) : (dp[i] < best)) best = dp[i];
        return verin_box_f64((double)best);
      }
      double best = verin_unbox_f64(verin_tbuf_read_elem(tb, 0));
      for (uint32_t i = 1; i < len; i++) {
        double cur = verin_unbox_f64(verin_tbuf_read_elem(tb, i));
        if (is_max ? (cur > best) : (cur < best)) best = cur;
      }
      return verin_box_f64(best);
    }
    if (verin_is_list_v(target)) {
      VerinList* l = verin_as_list(target);
      if (l->len == 0) return VERIN_NULL;
      VerinStr* fld = n > 0 ? verin_val_to_sstr(h, a0) : NULL;
#if defined(__AVX2__) || defined(__wasm_simd128__)
      if (!fld && l->len >= 4u && ((l->items[0] & 0x7ff0000000000000ULL) != 0x7ff0000000000000ULL)) {
        const VerinVal* items = l->items;
        uint32_t len = l->len, i = 0;
        double best; memcpy(&best, &items[0], 8);
        int all_num = 1;
#if defined(__AVX2__)
        const __m256i exp_mask = _mm256_set1_epi64x(0x7ff0000000000000LL);
        __m256d vb = _mm256_set1_pd(best);
        for (; i + 4u <= len; i += 4u) {
          __m256i v = _mm256_loadu_si256((const __m256i*)(items + i));
          if (__builtin_expect(_mm256_movemask_epi8(_mm256_cmpeq_epi64(_mm256_and_si256(v, exp_mask), exp_mask)) == 0, 1)) {
            __m256d vd = _mm256_castsi256_pd(v);
            vb = is_max ? _mm256_max_pd(vb, vd) : _mm256_min_pd(vb, vd);
          } else { all_num = 0; break; }
        }
        if (all_num) {
          double tmp[4]; _mm256_storeu_pd(tmp, vb);
          best = tmp[0];
          for (int k = 1; k < 4; k++) if (is_max ? (tmp[k] > best) : (tmp[k] < best)) best = tmp[k];
          for (; i < len; i++) {
            if ((items[i] & 0x7ff0000000000000ULL) == 0x7ff0000000000000ULL) { all_num = 0; break; }
            double cur; memcpy(&cur, &items[i], 8);
            if (is_max ? (cur > best) : (cur < best)) best = cur;
          }
          if (all_num) return verin_box_f64(best);
        }
#elif defined(__wasm_simd128__)
        const v128_t exp_mask = wasm_i64x2_splat(0x7ff0000000000000LL);
        v128_t vb = wasm_f64x2_splat(best);
        for (; i + 2u <= len; i += 2u) {
          v128_t v = wasm_v128_load(items + i);
          if (__builtin_expect(!wasm_v128_any_true(wasm_i64x2_eq(wasm_v128_and(v, exp_mask), exp_mask)), 1)) {
            vb = is_max ? wasm_f64x2_pmax(vb, v) : wasm_f64x2_pmin(vb, v);
          } else { all_num = 0; break; }
        }
        if (all_num) {
          double a = wasm_f64x2_extract_lane(vb, 0), b = wasm_f64x2_extract_lane(vb, 1);
          best = (is_max ? (b > a) : (b < a)) ? b : a;
          for (; i < len; i++) {
            if ((items[i] & 0x7ff0000000000000ULL) == 0x7ff0000000000000ULL) { all_num = 0; break; }
            double cur; memcpy(&cur, &items[i], 8);
            if (is_max ? (cur > best) : (cur < best)) best = cur;
          }
          if (all_num) return verin_box_f64(best);
        }
#endif
      }
#endif
      VerinVal best = fld ? verin_get_prop_lit(h, l->items[0], fld->ptr, fld->len) : l->items[0];
      for (uint32_t i = 1; i < l->len; i++) {
        VerinVal cur = fld ? verin_get_prop_lit(h, l->items[i], fld->ptr, fld->len) : l->items[i];
        bool better = (verin_is_str(cur) && verin_is_str(best))
          ? (is_max ? (verin_str_cmp_raw(verin_as_str(cur), verin_as_str(best)) > 0) : (verin_str_cmp_raw(verin_as_str(cur), verin_as_str(best)) < 0))
          : (is_max ? (verin_unbox_f64(cur) > verin_unbox_f64(best)) : (verin_unbox_f64(cur) < verin_unbox_f64(best)));
        if (better) best = cur;
      }
      return best;
    }
  }
  if (fn_len == 5 && memcmp(fn, "pluck", 5) == 0 && verin_is_list_v(target)) {
    VerinList* l = verin_as_list(target);
    VerinVal out = verin_list_new(h);
    VerinStr* fld = n > 0 ? verin_val_to_sstr(h, a0) : NULL;
    for (uint32_t i = 0; i < l->len; i++) {
      VerinVal v = fld ? verin_get_prop_lit(h, l->items[i], fld->ptr, fld->len) : VERIN_NULL;
      verin_list_push(h, out, v);
    }
    return out;
  }
  if (fn_len == 7 && memcmp(fn, "compact", 7) == 0 && verin_is_list_v(target)) {
    VerinList* l = verin_as_list(target);
    uint32_t len = l->len;
    uint32_t cap = len > 8u ? len : 8u;
    size_t list_sz = (sizeof(VerinList) + 7u) & ~7u;
    uint8_t* mem = (uint8_t*)verin_arena_alloc(&h->arena, list_sz + sizeof(VerinVal) * (size_t)cap);
    VerinList* o = (VerinList*)mem;
    VerinVal* dst = (VerinVal*)(mem + list_sz);
    const VerinVal* src = l->items;
    uint32_t out_n = 0, i = 0;
#if defined(__AVX2__)
    const __m256i vnull = _mm256_set1_epi64x((long long)VERIN_NULL);
    for (; i + 4u <= len; i += 4u) {
      __m256i v = _mm256_loadu_si256((const __m256i*)(src + i));
      if (__builtin_expect(_mm256_movemask_epi8(_mm256_cmpeq_epi64(v, vnull)) == 0, 1)) {
        _mm256_storeu_si256((__m256i*)(dst + out_n), v);
        out_n += 4u;
      } else {
        for (uint32_t k = 0; k < 4u; k++) if (src[i + k] != VERIN_NULL) dst[out_n++] = src[i + k];
      }
    }
#elif defined(__wasm_simd128__)
    const v128_t vnull = wasm_i64x2_splat((int64_t)VERIN_NULL);
    for (; i + 2u <= len; i += 2u) {
      v128_t v = wasm_v128_load(src + i);
      if (__builtin_expect(!wasm_v128_any_true(wasm_i64x2_eq(v, vnull)), 1)) {
        wasm_v128_store(dst + out_n, v);
        out_n += 2u;
      } else {
        if (src[i] != VERIN_NULL) dst[out_n++] = src[i];
        if (src[i + 1u] != VERIN_NULL) dst[out_n++] = src[i + 1u];
      }
    }
#endif
    for (; i < len; i++) if (src[i] != VERIN_NULL) dst[out_n++] = src[i];
    o->rc = 1; o->len = out_n; o->cap = cap; o->flags = VERIN_STR_ARENA; o->items = dst;
    return verin_tag_ptr(VERIN_TAG_LIST, o);
  }
  if (((fn_len == 4 && memcmp(fn, "uniq", 4) == 0) || (fn_len == 6 && memcmp(fn, "unique", 6) == 0)) && verin_is_list_v(target)) {
    return verin_list_uniq_core(h, verin_as_list(target), NULL);
  }
  if (fn_len == 12 && memcmp(fn, "uniq_by_keys", 12) == 0 && verin_is_list_v(target) && verin_is_list_v(a0)) {
    return verin_list_uniq_core(h, verin_as_list(target), verin_as_list(a0));
  }
  if (((fn_len == 4 && memcmp(fn, "flat", 4) == 0) || (fn_len == 7 && memcmp(fn, "flatten", 7) == 0)) && verin_is_list_v(target)) {
    VerinList* l = verin_as_list(target);
    VerinVal out = verin_list_new(h);
    for (uint32_t i = 0; i < l->len; i++) {
      if (verin_is_list_v(l->items[i])) verin_list_extend(h, out, l->items[i]);
      else verin_list_push(h, out, l->items[i]);
    }
    return out;
  }
  if (fn_len == 5 && memcmp(fn, "lines", 5) == 0) {
    return verin_str_lines(h, target);
  }
  if (fn_len == 6 && memcmp(fn, "select", 6) == 0) {
    if (verin_is_list_v(target)) {
      VerinList* l = verin_as_list(target);
      VerinVal out = verin_list_new(h);
      for (uint32_t i = 0; i < l->len; i++) {
        VerinVal item = l->items[i];
        if (!verin_is_rec_v(item) && !verin_is_struct_v(item)) { verin_list_push(h, out, item); continue; }
        VerinVal proj = verin_rec_new(h);
        for (uint32_t j = 0; j < n; j++) {
          VerinStr* fk = verin_val_to_sstr(h, args->items[j]);
          if (verin_has_prop_lit(item, fk->ptr, fk->len)) {
            verin_rec_set_lit(h, proj, fk->ptr, fk->len, verin_get_prop_lit(h, item, fk->ptr, fk->len));
          }
        }
        verin_list_push(h, out, proj);
      }
      return out;
    }
    if (verin_is_rec_v(target) || verin_is_struct_v(target)) {
      VerinVal proj = verin_rec_new(h);
      for (uint32_t j = 0; j < n; j++) {
        VerinStr* fk = verin_val_to_sstr(h, args->items[j]);
        if (verin_has_prop_lit(target, fk->ptr, fk->len)) {
          verin_rec_set_lit(h, proj, fk->ptr, fk->len, verin_get_prop_lit(h, target, fk->ptr, fk->len));
        }
      }
      return proj;
    }
    return target;
  }
  if (fn_len == 4 && memcmp(fn, "omit", 4) == 0) {
    uint32_t drop_n = n;
    VerinVal omit_one_out = target;
    int is_list = verin_is_list_v(target);
    VerinList* l = is_list ? verin_as_list(target) : NULL;
    uint32_t count = is_list ? l->len : 1u;
    VerinVal list_out = is_list ? verin_list_new(h) : VERIN_NULL;
    for (uint32_t i = 0; i < count; i++) {
      VerinVal item = is_list ? l->items[i] : target;
      VerinVal proj = item;
      if (verin_is_struct_v(item)) {
        VerinStruct* st = verin_as_struct(item);
        proj = verin_rec_new(h);
        for (uint32_t k = 0; k < st->desc->nfields; k++) {
          const VerinStr* kn = st->desc->field_names[k];
          int dropped = 0;
          for (uint32_t j = 0; j < drop_n; j++) {
            VerinStr* dk = verin_val_to_sstr(h, args->items[j]);
            if (dk->len == kn->len && memcmp(dk->ptr, kn->ptr, kn->len) == 0) { dropped = 1; break; }
          }
          if (!dropped) verin_rec_set_lit(h, proj, kn->ptr, kn->len, st->fields[k]);
        }
      } else if (verin_is_rec_v(item)) {
        VerinRec* r = verin_as_rec(item);
        proj = verin_rec_new(h);
        for (uint32_t k = 0; k < r->cap; k++) {
          if (r->entries[k].state != 1) continue;
          VerinStr* kn = r->entries[k].key;
          int dropped = 0;
          for (uint32_t j = 0; j < drop_n; j++) {
            VerinStr* dk = verin_val_to_sstr(h, args->items[j]);
            if (dk->len == kn->len && memcmp(dk->ptr, kn->ptr, kn->len) == 0) { dropped = 1; break; }
          }
          if (!dropped) verin_rec_set_lit(h, proj, kn->ptr, kn->len, r->entries[k].val);
        }
      }
      if (is_list) verin_list_push(h, list_out, proj);
      else omit_one_out = proj;
    }
    return is_list ? list_out : omit_one_out;
  }
  if (fn_len == 4 && memcmp(fn, "trim", 4) == 0) return verin_str_trim(h, target);
  if (fn_len == 5 && memcmp(fn, "split", 5) == 0) return verin_str_split(h, target, a0);
  if (fn_len == 5 && memcmp(fn, "lines", 5) == 0) return verin_str_lines(h, target);
  if (fn_len == 5 && memcmp(fn, "chars", 5) == 0) return verin_str_chars(h, target);
  if ((fn_len == 3 && memcmp(fn, "len", 3) == 0) || (fn_len == 5 && memcmp(fn, "count", 5) == 0)) return verin_box_f64((double)verin_val_len(target));
  if (fn_len == 3 && memcmp(fn, "has", 3) == 0) return verin_val_has(h, target, a0) ? VERIN_TRUE : VERIN_FALSE;
  if (fn_len == 3 && memcmp(fn, "int", 3) == 0) return verin_box_f64(verin_to_int(target));
  if (fn_len == 5 && memcmp(fn, "float", 5) == 0) return verin_box_f64(verin_unbox_f64(target));
  if (fn_len == 4 && memcmp(fn, "bool", 4) == 0) return verin_is_truthy(target) ? VERIN_TRUE : VERIN_FALSE;
  if (fn_len == 7 && memcmp(fn, "type_of", 7) == 0) return verin_type_of(target);
  if (fn_len == 3 && memcmp(fn, "str", 3) == 0) return verin_to_str(h, target);
  if (fn_len == 4 && memcmp(fn, "fail", 4) == 0) {
    VerinVal r = verin_rec_new(h);
    verin_rec_set_lit(h, r, "ok", 2, VERIN_FALSE);
    verin_rec_set_lit(h, r, "error", 5, verin_to_str(h, target));
    return r;
  }
  if (fn_len == 2 && memcmp(fn, "ok", 2) == 0) {
    VerinVal r = verin_rec_new(h);
    verin_rec_set_lit(h, r, "ok", 2, VERIN_TRUE);
    verin_rec_set_lit(h, r, "value", 5, target);
    return r;
  }
  return VERIN_NULL;
}

void verin_val_print(VerinVal v) {
  if (verin_is_null(v)) {
    fputs("null", stdout);
  } else if (v == VERIN_TRUE) {
    fputs("true", stdout);
  } else if (v == VERIN_FALSE) {
    fputs("false", stdout);
  } else if (verin_is_num(v)) {
    double d;
    memcpy(&d, &v, sizeof(d));
    printf("%.15g", d);
  } else if (verin_is_str(v)) {
    VerinStr* s = verin_as_str(v);
    putchar('"');
    fwrite(s->ptr, 1, s->len, stdout);
    putchar('"');
  } else if (verin_is_list_v(v)) {
    VerinList* l = verin_as_list(v);
    putchar('[');
    for (uint32_t i = 0; i < l->len; i++) {
      if (i > 0) fputs(", ", stdout);
      verin_val_print(l->items[i]);
    }
    putchar(']');
  } else if (verin_is_rec_v(v)) {
    VerinRec* r = verin_as_rec(v);
    putchar('{');
    bool first = true;
    for (uint32_t i = 0; i < r->cap; i++) {
      if (r->entries[i].state == 1) {
        if (!first) fputs(", ", stdout);
        first = false;
        putchar('"');
        fwrite(r->entries[i].key->ptr, 1, r->entries[i].key->len, stdout);
        fputs("\": ", stdout);
        verin_val_print(r->entries[i].val);
      }
    }
    putchar('}');
  }
}

/* ===================== Phase 2: SHA-256, Journal, JSON Decode, Tx, Postpone, Caps ===================== */

static VerinRtExtra* verin_extra(VerinRtHeader* h) {
  if (__builtin_expect(h->extra == NULL, 0)) {
    h->extra = (VerinRtExtra*)calloc(1, sizeof(VerinRtExtra));
    if (!h->extra) abort();
    h->extra->rng_state = 0x9e3779b97f4a7c15ULL;
    /* Deterministic 32-hex-char run traceId seeded from machine address + rng_state */
    uint64_t a = 0x9e3779b97f4a7c15ULL ^ (uint64_t)(uintptr_t)h;
    uint64_t b = a * 0xbf58476d1ce4e5b9ULL;
    a ^= a >> 30; a *= 0xbf58476d1ce4e5b9ULL; a ^= a >> 27;
    b ^= b >> 30; b *= 0x94d049bb133111ebULL; b ^= b >> 31;
    snprintf(h->extra->trace_id, sizeof(h->extra->trace_id), "%016llx%016llx",
             (unsigned long long)a, (unsigned long long)b);
  }
  return h->extra;
}

static inline uint32_t rotr32(uint32_t x, uint32_t n) { return (x >> n) | (x << (32u - n)); }

static inline void verin_sha256_block(uint32_t H[8], const uint8_t blk[64]) {
  static const uint32_t K[64] = {
    0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
    0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
    0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
    0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
    0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
    0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
    0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
    0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
  };
  uint32_t wk[64];
#if defined(__SSSE3__)
  const __m128i bswap32 = _mm_setr_epi8(3,2,1,0, 7,6,5,4, 11,10,9,8, 15,14,13,12);
  __m128i w0 = _mm_shuffle_epi8(_mm_loadu_si128((const __m128i*)(blk + 0)),  bswap32);
  __m128i w1 = _mm_shuffle_epi8(_mm_loadu_si128((const __m128i*)(blk + 16)), bswap32);
  __m128i w2 = _mm_shuffle_epi8(_mm_loadu_si128((const __m128i*)(blk + 32)), bswap32);
  __m128i w3 = _mm_shuffle_epi8(_mm_loadu_si128((const __m128i*)(blk + 48)), bswap32);
  _mm_storeu_si128((__m128i*)(wk + 0),  _mm_add_epi32(w0, _mm_loadu_si128((const __m128i*)(K + 0))));
  _mm_storeu_si128((__m128i*)(wk + 4),  _mm_add_epi32(w1, _mm_loadu_si128((const __m128i*)(K + 4))));
  _mm_storeu_si128((__m128i*)(wk + 8),  _mm_add_epi32(w2, _mm_loadu_si128((const __m128i*)(K + 8))));
  _mm_storeu_si128((__m128i*)(wk + 12), _mm_add_epi32(w3, _mm_loadu_si128((const __m128i*)(K + 12))));
  for (int i = 16; i < 64; i += 4) {
    /* 4-lane SSSE3 SHA-256 message schedule: w[i..i+3] from w0..w3 */
    __m128i s0_in = _mm_alignr_epi8(w1, w0, 4);  /* w[i-15..i-12] */
    __m128i s0 = _mm_xor_si128(
      _mm_xor_si128(_mm_or_si128(_mm_srli_epi32(s0_in, 7), _mm_slli_epi32(s0_in, 25)),
                    _mm_or_si128(_mm_srli_epi32(s0_in, 18), _mm_slli_epi32(s0_in, 14))),
      _mm_srli_epi32(s0_in, 3));
    __m128i w_m7 = _mm_alignr_epi8(w3, w2, 4);   /* w[i-7..i-4] */
    __m128i base = _mm_add_epi32(_mm_add_epi32(w0, s0), w_m7);
    /* First 2 lanes depend on w3 lanes 2,3 (w[i-2], w[i-1]) */
    __m128i s1a_in = _mm_srli_si128(w3, 8);      /* [w[i-2], w[i-1], 0, 0] */
    __m128i s1a = _mm_xor_si128(
      _mm_xor_si128(_mm_or_si128(_mm_srli_epi32(s1a_in, 17), _mm_slli_epi32(s1a_in, 15)),
                    _mm_or_si128(_mm_srli_epi32(s1a_in, 19), _mm_slli_epi32(s1a_in, 13))),
      _mm_srli_epi32(s1a_in, 10));
    __m128i wn = _mm_add_epi32(base, s1a);       /* lanes 0,1 final; lanes 2,3 need s1(wn[0,1]) */
    __m128i s1b_in = _mm_slli_si128(wn, 8);      /* [0, 0, wn[0], wn[1]] */
    __m128i s1b = _mm_xor_si128(
      _mm_xor_si128(_mm_or_si128(_mm_srli_epi32(s1b_in, 17), _mm_slli_epi32(s1b_in, 15)),
                    _mm_or_si128(_mm_srli_epi32(s1b_in, 19), _mm_slli_epi32(s1b_in, 13))),
      _mm_srli_epi32(s1b_in, 10));
    wn = _mm_add_epi32(wn, s1b);
    _mm_storeu_si128((__m128i*)(wk + i), _mm_add_epi32(wn, _mm_loadu_si128((const __m128i*)(K + i))));
    w0 = w1; w1 = w2; w2 = w3; w3 = wn;
  }
#else
  uint32_t w[64];
  for (int i = 0; i < 16; i++) {
    w[i] = ((uint32_t)blk[i*4] << 24) | ((uint32_t)blk[i*4 + 1] << 16) |
           ((uint32_t)blk[i*4 + 2] << 8) | (uint32_t)blk[i*4 + 3];
    wk[i] = w[i] + K[i];
  }
  for (int i = 16; i < 64; i++) {
    uint32_t s0 = rotr32(w[i-15], 7) ^ rotr32(w[i-15], 18) ^ (w[i-15] >> 3);
    uint32_t s1 = rotr32(w[i-2], 17) ^ rotr32(w[i-2], 19) ^ (w[i-2] >> 10);
    w[i] = w[i-16] + s0 + w[i-7] + s1;
    wk[i] = w[i] + K[i];
  }
#endif
  uint32_t a=H[0],b=H[1],c=H[2],d=H[3],e=H[4],f=H[5],g=H[6],hh=H[7];
  #define VERIN_SHA256_STEP(a,b,c,d,e,f,g,hh,wki) do { \
    uint32_t t1 = (hh) + (rotr32((e), 6) ^ rotr32((e), 11) ^ rotr32((e), 25)) + (((e) & (f)) ^ ((~(e)) & (g))) + (wki); \
    uint32_t t2 = (rotr32((a), 2) ^ rotr32((a), 13) ^ rotr32((a), 22)) + (((a) & (b)) ^ ((a) & (c)) ^ ((b) & (c))); \
    (d) += t1; (hh) = t1 + t2; \
  } while (0)
  for (int i = 0; i < 64; i += 8) {
    VERIN_SHA256_STEP(a,b,c,d,e,f,g,hh, wk[i+0]);
    VERIN_SHA256_STEP(hh,a,b,c,d,e,f,g, wk[i+1]);
    VERIN_SHA256_STEP(g,hh,a,b,c,d,e,f, wk[i+2]);
    VERIN_SHA256_STEP(f,g,hh,a,b,c,d,e, wk[i+3]);
    VERIN_SHA256_STEP(e,f,g,hh,a,b,c,d, wk[i+4]);
    VERIN_SHA256_STEP(d,e,f,g,hh,a,b,c, wk[i+5]);
    VERIN_SHA256_STEP(c,d,e,f,g,hh,a,b, wk[i+6]);
    VERIN_SHA256_STEP(b,c,d,e,f,g,hh,a, wk[i+7]);
  }
  #undef VERIN_SHA256_STEP
  H[0]+=a; H[1]+=b; H[2]+=c; H[3]+=d; H[4]+=e; H[5]+=f; H[6]+=g; H[7]+=hh;
}

static void verin_sha256_raw(const uint8_t* data, size_t len, uint8_t out[32]) {
  uint32_t H[8] = {
    0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19
  };
  size_t off = 0;
  for (; off + 64u <= len; off += 64u) {
    verin_sha256_block(H, data + off);
  }
  uint8_t tail[128];
  size_t rem = len - off;
  size_t pad_total = (rem + 9u <= 64u) ? 64u : 128u;
  if (rem > 0) memcpy(tail, data + off, rem);
  tail[rem] = 0x80;
  memset(tail + rem + 1u, 0, pad_total - rem - 9u);
  uint64_t bit_len = (uint64_t)len * 8ULL;
  for (int i = 0; i < 8; i++) tail[pad_total - 1u - (size_t)i] = (uint8_t)(bit_len >> (i * 8));
  verin_sha256_block(H, tail);
  if (pad_total == 128u) verin_sha256_block(H, tail + 64);
  for (int i = 0; i < 8; i++) {
    out[i*4 + 0] = (uint8_t)(H[i] >> 24);
    out[i*4 + 1] = (uint8_t)(H[i] >> 16);
    out[i*4 + 2] = (uint8_t)(H[i] >> 8);
    out[i*4 + 3] = (uint8_t)(H[i]);
  }
}

static void verin_hex_encode_raw(const uint8_t* src, uint32_t len, char* dst) {
  static const char H[] = "0123456789abcdef";
  uint32_t i = 0;
#if defined(__wasm_simd128__)
  v128_t lut = wasm_v128_load(H);
  v128_t mask0f = wasm_i8x16_splat(0x0f);
  for (; i + 16u <= len; i += 16u) {
    v128_t v = wasm_v128_load(src + i);
    v128_t hi = wasm_v128_and(wasm_u16x8_shr(v, 4), mask0f);
    v128_t lo = wasm_v128_and(v, mask0f);
    v128_t a = wasm_i8x16_shuffle(hi, lo, 0,16,1,17,2,18,3,19,4,20,5,21,6,22,7,23);
    v128_t b = wasm_i8x16_shuffle(hi, lo, 8,24,9,25,10,26,11,27,12,28,13,29,14,30,15,31);
    wasm_v128_store(dst + i * 2u, wasm_i8x16_swizzle(lut, a));
    wasm_v128_store(dst + i * 2u + 16u, wasm_i8x16_swizzle(lut, b));
  }
#elif defined(__AVX2__)
  if (len >= 32u) {
    __m256i lut = _mm256_broadcastsi128_si256(_mm_loadu_si128((const __m128i*)H));
    __m256i mask0f = _mm256_set1_epi8(0x0f);
    for (; i + 32u <= len; i += 32u) {
      __m256i v = _mm256_loadu_si256((const __m256i*)(src + i));
      __m256i hi = _mm256_and_si256(_mm256_srli_epi16(v, 4), mask0f);
      __m256i lo = _mm256_and_si256(v, mask0f);
      __m256i h0 = _mm256_shuffle_epi8(lut, _mm256_unpacklo_epi8(hi, lo));
      __m256i h1 = _mm256_shuffle_epi8(lut, _mm256_unpackhi_epi8(hi, lo));
      _mm256_storeu_si256((__m256i*)(dst + i * 2u),       _mm256_permute2x128_si256(h0, h1, 0x20));
      _mm256_storeu_si256((__m256i*)(dst + i * 2u + 32u), _mm256_permute2x128_si256(h0, h1, 0x31));
    }
  }
#endif
#if defined(__SSSE3__)
  if (i + 16u <= len) {
    __m128i lut = _mm_loadu_si128((const __m128i*)H);
    __m128i mask0f = _mm_set1_epi8(0x0f);
    for (; i + 16u <= len; i += 16u) {
      __m128i v = _mm_loadu_si128((const __m128i*)(src + i));
      __m128i hi = _mm_and_si128(_mm_srli_epi16(v, 4), mask0f);
      __m128i lo = _mm_and_si128(v, mask0f);
      __m128i a = _mm_unpacklo_epi8(hi, lo);
      __m128i b = _mm_unpackhi_epi8(hi, lo);
      _mm_storeu_si128((__m128i*)(dst + i * 2u), _mm_shuffle_epi8(lut, a));
      _mm_storeu_si128((__m128i*)(dst + i * 2u + 16u), _mm_shuffle_epi8(lut, b));
    }
  }
#endif
  for (; i < len; i++) {
    dst[i * 2u] = H[src[i] >> 4];
    dst[i * 2u + 1u] = H[src[i] & 0xf];
  }
}

void verin_sha256_hex(const uint8_t* data, size_t len, char out_hex[65]) {
  uint8_t digest[32];
  verin_sha256_raw(data, len, digest);
  verin_hex_encode_raw(digest, 32u, out_hex);
  out_hex[64] = '\0';
}

static void verin_hmac_sha256_hex(const uint8_t* key, size_t key_len, const uint8_t* msg, size_t msg_len, char out_hex[65]) {
  uint8_t kblock[64];
  memset(kblock, 0, 64);
  if (key_len > 64) verin_sha256_raw(key, key_len, kblock);
  else if (key_len > 0) memcpy(kblock, key, key_len);

  uint8_t ipad[64], opad[64];
  for (int i = 0; i < 64; i++) { ipad[i] = kblock[i] ^ 0x36; opad[i] = kblock[i] ^ 0x5c; }

  /* Zero-malloc streaming inner SHA-256(ipad || msg) */
  uint32_t H[8] = {
    0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19
  };
  verin_sha256_block(H, ipad);
  size_t off = 0;
  for (; off + 64u <= msg_len; off += 64u) {
    verin_sha256_block(H, msg + off);
  }
  uint8_t tail[128];
  size_t rem = msg_len - off;
  size_t pad_total = (rem + 9u <= 64u) ? 64u : 128u;
  if (rem > 0) memcpy(tail, msg + off, rem);
  tail[rem] = 0x80;
  memset(tail + rem + 1u, 0, pad_total - rem - 9u);
  uint64_t bit_len = (64ULL + (uint64_t)msg_len) * 8ULL;
  for (int i = 0; i < 8; i++) tail[pad_total - 1u - (size_t)i] = (uint8_t)(bit_len >> (i * 8));
  verin_sha256_block(H, tail);
  if (pad_total == 128u) verin_sha256_block(H, tail + 64);

  /* Outer SHA-256(opad || inner) — always 96 bytes = 2 blocks */
  uint8_t outer_tail[64];
  for (int i = 0; i < 8; i++) {
    outer_tail[i*4 + 0] = (uint8_t)(H[i] >> 24);
    outer_tail[i*4 + 1] = (uint8_t)(H[i] >> 16);
    outer_tail[i*4 + 2] = (uint8_t)(H[i] >> 8);
    outer_tail[i*4 + 3] = (uint8_t)(H[i]);
  }
  outer_tail[32] = 0x80;
  memset(outer_tail + 33, 0, 23);
  /* 96 bytes = 768 bits = 0x0000000000000300 */
  outer_tail[56] = 0; outer_tail[57] = 0; outer_tail[58] = 0; outer_tail[59] = 0;
  outer_tail[60] = 0; outer_tail[61] = 0; outer_tail[62] = 0x03; outer_tail[63] = 0x00;

  uint32_t H2[8] = {
    0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19
  };
  verin_sha256_block(H2, opad);
  verin_sha256_block(H2, outer_tail);
  uint8_t digest[32];
  for (int i = 0; i < 8; i++) {
    digest[i*4 + 0] = (uint8_t)(H2[i] >> 24);
    digest[i*4 + 1] = (uint8_t)(H2[i] >> 16);
    digest[i*4 + 2] = (uint8_t)(H2[i] >> 8);
    digest[i*4 + 3] = (uint8_t)(H2[i]);
  }
  verin_hex_encode_raw(digest, 32u, out_hex);
  out_hex[64] = '\0';
}

static __attribute__((noinline, cold)) void verin_journal_append_slow(
    VerinRtHeader* h, const char* kind, int32_t from_state, int32_t to_state, int32_t event_id) {
  VerinRtExtra* ex = verin_extra(h);
  if (ex->journal_len >= ex->journal_cap) {
    uint32_t ncap = ex->journal_cap ? ex->journal_cap * 2u : 16u;
    ex->journal = (VerinJournalEntry*)realloc(ex->journal, sizeof(VerinJournalEntry) * ncap);
    ex->journal_cap = ncap;
  }
  VerinJournalEntry* e = &ex->journal[ex->journal_len];
  e->seq = ex->journal_len + 1u;
  e->from_state = from_state;
  e->to_state = to_state;
  e->event_id = event_id;
  snprintf(e->kind, sizeof(e->kind), "%s", kind);
  if (ex->journal_len > 0) memcpy(e->prev_hash, ex->journal[ex->journal_len - 1u].hash, 65);
  else strcpy(e->prev_hash, "genesis");
  char payload[256];
  int plen = snprintf(payload, sizeof(payload), "%u|%s|%d|%d|%d|%s",
                      e->seq, e->kind, e->from_state, e->to_state, e->event_id, e->prev_hash);
  verin_sha256_hex((const uint8_t*)payload, (size_t)plen, e->hash);
  ex->journal_len++;
}

void verin_journal_append(VerinRtHeader* h, const char* kind, int32_t from_state, int32_t to_state, int32_t event_id) {
  if (__builtin_expect(!h->record_journal, 1)) return;
  verin_journal_append_slow(h, kind, from_state, to_state, event_id);
}

int32_t verin_journal_verify(VerinRtHeader* h) {
  if (!h->extra) return 1;
  const char* prev = "genesis";
  for (uint32_t i = 0; i < h->extra->journal_len; i++) {
    VerinJournalEntry* e = &h->extra->journal[i];
    if (strcmp(e->prev_hash, prev) != 0) return 0;
    char payload[256];
    int plen = snprintf(payload, sizeof(payload), "%u|%s|%d|%d|%d|%s",
                        e->seq, e->kind, e->from_state, e->to_state, e->event_id, e->prev_hash);
    char expected[65];
    verin_sha256_hex((const uint8_t*)payload, (size_t)plen, expected);
    if (strcmp(e->hash, expected) != 0) return 0;
    prev = e->hash;
  }
  return 1;
}

uint32_t verin_journal_len(VerinRtHeader* h) {
  return h->extra ? h->extra->journal_len : 0;
}

/* Minimal recursive-descent JSON decoder into arena VerinVal (fail-closed) */
typedef struct { const char* p; const char* end; VerinRtHeader* h; int depth; bool err; } JsonParser;

static void jp_ws(JsonParser* jp) {
  while (jp->p < jp->end && (*jp->p == ' ' || *jp->p == '\t' || *jp->p == '\n' || *jp->p == '\r')) jp->p++;
}

static VerinVal jp_val(JsonParser* jp);

static inline const char* jp_scan_str_stop(const char* p, const char* end, uint32_t* ascii_out) {
  uint32_t non_ascii = 0;
#if defined(__wasm_simd128__)
  v128_t vq = wasm_i8x16_splat('"');
  v128_t vbs = wasm_i8x16_splat('\\');
  while (p + 16 <= end) {
    v128_t v = wasm_v128_load(p);
    uint32_t m = (uint32_t)wasm_i8x16_bitmask(wasm_v128_or(wasm_i8x16_eq(v, vq), wasm_i8x16_eq(v, vbs)));
    uint32_t hi = (uint32_t)wasm_i8x16_bitmask(v);
    if (m != 0u) {
      uint32_t bit = (uint32_t)__builtin_ctz(m);
      non_ascii |= hi & ((1u << bit) - 1u);
      *ascii_out = (non_ascii == 0u) ? VERIN_STR_ASCII : 0u;
      return p + bit;
    }
    non_ascii |= hi;
    p += 16;
  }
#elif defined(__SSE2__)
#if defined(__AVX2__)
  if (end - p >= 32) {
    __m256i vq32 = _mm256_set1_epi8('"');
    __m256i vbs32 = _mm256_set1_epi8('\\');
    while (p + 32 <= end) {
      __m256i v = _mm256_loadu_si256((const __m256i*)p);
      uint32_t m = (uint32_t)_mm256_movemask_epi8(_mm256_or_si256(_mm256_cmpeq_epi8(v, vq32), _mm256_cmpeq_epi8(v, vbs32)));
      uint32_t hi = (uint32_t)_mm256_movemask_epi8(v);
      if (m != 0u) {
        uint32_t bit = (uint32_t)__builtin_ctz(m);
        non_ascii |= hi & ((1u << bit) - 1u);
        *ascii_out = (non_ascii == 0u) ? VERIN_STR_ASCII : 0u;
        return p + bit;
      }
      non_ascii |= hi;
      p += 32;
    }
  }
#endif
  __m128i vq = _mm_set1_epi8('"');
  __m128i vbs = _mm_set1_epi8('\\');
  while (p + 16 <= end) {
    __m128i v = _mm_loadu_si128((const __m128i*)p);
    uint32_t m = (uint32_t)_mm_movemask_epi8(_mm_or_si128(_mm_cmpeq_epi8(v, vq), _mm_cmpeq_epi8(v, vbs)));
    uint32_t hi = (uint32_t)_mm_movemask_epi8(v);
    if (m != 0u) {
      uint32_t bit = (uint32_t)__builtin_ctz(m);
      non_ascii |= hi & ((1u << bit) - 1u);
      *ascii_out = (non_ascii == 0u) ? VERIN_STR_ASCII : 0u;
      return p + bit;
    }
    non_ascii |= hi;
    p += 16;
  }
#endif
  while (p < end && *p != '"' && *p != '\\') {
    non_ascii |= (uint32_t)((unsigned char)*p & 0x80u);
    p++;
  }
  *ascii_out = (non_ascii == 0u) ? VERIN_STR_ASCII : 0u;
  return p;
}

static VerinVal jp_str(JsonParser* jp) {
  if (jp->p >= jp->end || *jp->p != '"') { jp->err = true; return VERIN_NULL; }
  jp->p++;
  const char* start = jp->p;
  uint32_t ascii_flag = VERIN_STR_ASCII;
  const char* p = jp_scan_str_stop(start, jp->end, &ascii_flag);
  if (__builtin_expect(p < jp->end && *p == '"', 1)) {
    /* Fast path: unescaped JSON string -> single bulk arena copy with fused ASCII flag! */
    jp->p = p + 1;
    uint32_t slen = (uint32_t)(p - start);
    uint8_t* mem = (uint8_t*)verin_arena_alloc(&jp->h->arena, sizeof(VerinStr) + (size_t)slen + 1u);
    VerinStr* s = (VerinStr*)mem;
    char* buf = (char*)(mem + sizeof(VerinStr));
    if (slen > 0) memcpy(buf, start, slen);
    buf[slen] = '\0';
    s->rc = 1; s->len = slen; s->flags = ascii_flag | VERIN_STR_ARENA; s->hash = 0; s->ptr = buf;
    return verin_tag_ptr(VERIN_TAG_STR, s);
  }
  char stack[256];
  VerinStrBuf sb = { stack, 0, sizeof(stack), false };
  if (p > start) sb_append(&sb, start, (size_t)(p - start));
  jp->p = p;
  while (jp->p < jp->end && *jp->p != '"') {
    if (*jp->p == '\\') {
      if (jp->p + 1 >= jp->end) {
        if (sb.on_heap) free(sb.buf);
        jp->err = true;
        return VERIN_NULL;
      }
      jp->p++;
      char c = *jp->p++;
      if (c == 'n') c = '\n';
      else if (c == 'r') c = '\r';
      else if (c == 't') c = '\t';
      sb_append(&sb, &c, 1);
    } else {
      const char* seg = jp->p;
      uint32_t seg_ascii = 0;
      const char* stop = jp_scan_str_stop(seg, jp->end, &seg_ascii);
      if (stop > seg) sb_append(&sb, seg, (size_t)(stop - seg));
      jp->p = stop;
    }
  }
  if (jp->p >= jp->end || *jp->p != '"') {
    if (sb.on_heap) free(sb.buf);
    jp->err = true;
    return VERIN_NULL;
  }
  jp->p++;
  VerinStr* s = verin_str_copy_arena(jp->h, sb.buf, (uint32_t)sb.len);
  if (sb.on_heap) free(sb.buf);
  return verin_tag_ptr(VERIN_TAG_STR, s);
}

static VerinVal jp_val(JsonParser* jp) {
  if (jp->err) return VERIN_NULL;
  jp_ws(jp);
  if (jp->p >= jp->end) { jp->err = true; return VERIN_NULL; }
  char c = *jp->p;
  if (c == '"') return jp_str(jp);
  if (c == 't' && jp->p + 4 <= jp->end && memcmp(jp->p, "true", 4) == 0) { jp->p += 4; return VERIN_TRUE; }
  if (c == 'f' && jp->p + 5 <= jp->end && memcmp(jp->p, "false", 5) == 0) { jp->p += 5; return VERIN_FALSE; }
  if (c == 'n' && jp->p + 4 <= jp->end && memcmp(jp->p, "null", 4) == 0) { jp->p += 4; return VERIN_NULL; }
  if (c == '[') {
    if (jp->depth >= 128) { jp->err = true; return VERIN_NULL; }
    jp->depth++;
    jp->p++;
    VerinVal arr = verin_list_new(jp->h);
    jp_ws(jp);
    if (jp->p < jp->end && *jp->p == ']') { jp->p++; jp->depth--; return arr; }
    while (jp->p < jp->end) {
      VerinVal elem = jp_val(jp);
      if (jp->err) { jp->depth--; return VERIN_NULL; }
      arr = verin_list_push(jp->h, arr, elem);
      jp_ws(jp);
      if (jp->p < jp->end && *jp->p == ',') { jp->p++; continue; }
      if (jp->p < jp->end && *jp->p == ']') { jp->p++; jp->depth--; return arr; }
      jp->err = true;
      jp->depth--;
      return VERIN_NULL;
    }
    jp->err = true;
    jp->depth--;
    return VERIN_NULL;
  }
  if (c == '{') {
    if (jp->depth >= 128) { jp->err = true; return VERIN_NULL; }
    jp->depth++;
    jp->p++;
    VerinVal rec = verin_rec_new(jp->h);
    jp_ws(jp);
    if (jp->p < jp->end && *jp->p == '}') { jp->p++; jp->depth--; return rec; }
    while (jp->p < jp->end) {
      jp_ws(jp);
      VerinVal k = jp_str(jp);
      if (jp->err || !verin_is_str(k)) { jp->err = true; jp->depth--; return VERIN_NULL; }
      jp_ws(jp);
      if (jp->p >= jp->end || *jp->p != ':') { jp->err = true; jp->depth--; return VERIN_NULL; }
      jp->p++;
      VerinVal v = jp_val(jp);
      if (jp->err) { jp->depth--; return VERIN_NULL; }
      rec = verin_rec_set_sstr(jp->h, rec, verin_as_str(k), v);
      jp_ws(jp);
      if (jp->p < jp->end && *jp->p == ',') { jp->p++; continue; }
      if (jp->p < jp->end && *jp->p == '}') { jp->p++; jp->depth--; return rec; }
      jp->err = true;
      jp->depth--;
      return VERIN_NULL;
    }
    jp->err = true;
    jp->depth--;
    return VERIN_NULL;
  }
  if (c == '-' || (c >= '0' && c <= '9')) {
    const char* start = jp->p;
    const char* q = start;
    bool neg = false;
    if (q < jp->end && *q == '-') { neg = true; q++; }
    if (q >= jp->end || *q < '0' || *q > '9') { jp->err = true; return VERIN_NULL; }
    uint64_t iv = 0;
    const char* dig_start = q;
    while (q < jp->end && *q >= '0' && *q <= '9') {
      iv = iv * 10ULL + (uint64_t)(*q - '0');
      q++;
    }
    /* Fast path: exact integer <= 15 digits (no '.', no 'e'/'E') -> zero strtod! */
    if (__builtin_expect((size_t)(q - dig_start) <= 15u && (q >= jp->end || (*q != '.' && *q != 'e' && *q != 'E')), 1)) {
      jp->p = q;
      double d = (double)iv;
      return verin_box_f64(neg ? -d : d);
    }
    if (q < jp->end && *q == '.') {
      q++;
      if (q >= jp->end || *q < '0' || *q > '9') { jp->err = true; return VERIN_NULL; }
      while (q < jp->end && *q >= '0' && *q <= '9') q++;
    }
    if (q < jp->end && (*q == 'e' || *q == 'E')) {
      q++;
      if (q < jp->end && (*q == '+' || *q == '-')) q++;
      if (q >= jp->end || *q < '0' || *q > '9') { jp->err = true; return VERIN_NULL; }
      while (q < jp->end && *q >= '0' && *q <= '9') q++;
    }
    size_t nlen = (size_t)(q - start);
    if (nlen == 0 || nlen >= 64) { jp->err = true; return VERIN_NULL; }
    char numbuf[64];
    memcpy(numbuf, start, nlen);
    numbuf[nlen] = '\0';
    char* endp = NULL;
    double d = strtod(numbuf, &endp);
    if (endp != numbuf + nlen) { jp->err = true; return VERIN_NULL; }
    jp->p = q;
    return verin_box_f64(d);
  }
  jp->err = true;
  return VERIN_NULL;
}

VerinVal verin_json_decode(VerinRtHeader* h, VerinVal sv) {
  VerinStr* s = verin_val_to_sstr(h, sv);
  JsonParser jp = { s->ptr, s->ptr + s->len, h, 0, false };
  VerinVal v = jp_val(&jp);
  jp_ws(&jp);
  if (jp.err || jp.p != jp.end) return VERIN_NULL;
  return v;
}

/* Native transact / sandbox rollback via flat durable struct snapshot */
void verin_tbuf_cow_durable(VerinRtHeader* h, VerinVal* slot) {
  if (__builtin_expect(!h->extra || h->extra->tx_len == 0, 1)) return;
  VerinVal v = *slot;
  if (verin_is_list_v(v)) {
    VerinList* l = verin_as_list(v);
    if (l->rc <= 1 && !(l->flags & VERIN_STR_ARENA)) return;
    VerinList* hl = (VerinList*)malloc(sizeof(VerinList));
    if (!hl) abort();
    hl->rc = 1;
    hl->len = l->len;
    hl->cap = l->cap > l->len ? l->cap : (l->len > 8u ? l->len : 8u);
    hl->flags = 0;
    hl->items = (VerinVal*)malloc(sizeof(VerinVal) * hl->cap);
    if (!hl->items) abort();
    for (uint32_t i = 0; i < l->len; i++) hl->items[i] = verin_promote(h, l->items[i]);
    *slot = verin_tag_ptr(VERIN_TAG_LIST, hl);
    if (!(l->flags & VERIN_STR_ARENA)) verin_defer_push(h, v);
    return;
  }
  if (!verin_is_tbuf_v(v)) return;
  VerinTypedBuf* tb = verin_as_tbuf(v);
  if (tb->rc <= 1 && !(tb->flags & VERIN_STR_ARENA)) return;
  VerinTypedBuf* ht = (VerinTypedBuf*)malloc(sizeof(VerinTypedBuf));
  if (!ht) abort();
  ht->rc = 1;
  ht->len = tb->len;
  if (tb->flags & VERIN_TBUF_BITSET) {
    uint32_t nw = (tb->len + 63u) >> 6;
    ht->cap = nw > 0 ? nw : 1u;
    ht->flags = VERIN_TBUF_BITSET;
    ht->elem_kind = VERIN_ELEM_U64;
    ht->elem_size = 8;
    ht->_pad = 0;
    ht->data = (uint8_t*)calloc(ht->cap, 8);
    if (!ht->data) abort();
    if (nw > 0) memcpy(ht->data, tb->data, (size_t)nw * 8u);
    *slot = verin_tag_ptr(VERIN_TAG_TBUF, ht);
    if (!(tb->flags & VERIN_STR_ARENA)) verin_defer_push(h, v);
    return;
  }
  ht->cap = tb->cap > tb->len ? tb->cap : (tb->len > 8u ? tb->len : 8u);
  ht->flags = 0;
  ht->elem_kind = tb->elem_kind;
  ht->elem_size = tb->elem_size;
  ht->_pad = 0;
  ht->data = (uint8_t*)verin_simd_calloc((size_t)ht->cap * (size_t)ht->elem_size + VERIN_SIMD_GUARD);
  if (!ht->data) abort();
  if (tb->elem_kind == VERIN_ELEM_VAL) {
    VerinVal* dst = (VerinVal*)ht->data;
    const VerinVal* src = (const VerinVal*)tb->data;
    for (uint32_t i = 0; i < tb->len; i++) dst[i] = verin_promote(h, src[i]);
  } else if (tb->len > 0) {
    memcpy(ht->data, tb->data, (size_t)tb->len * (size_t)tb->elem_size);
  }
  *slot = verin_tag_ptr(VERIN_TAG_TBUF, ht);
  if (!(tb->flags & VERIN_STR_ARENA)) verin_defer_push(h, v);
}

void verin_tx_begin(VerinRtHeader* h, int32_t mode, uint64_t machine_bytes) {
  VerinRtExtra* ex = verin_extra(h);
  if (ex->tx_len >= ex->tx_cap) {
    uint32_t ncap = ex->tx_cap ? ex->tx_cap * 2u : 4u;
    ex->tx_stack = (VerinTxFrame*)realloc(ex->tx_stack, sizeof(VerinTxFrame) * ncap);
    ex->tx_cap = ncap;
  }
  VerinTxFrame* f = &ex->tx_stack[ex->tx_len++];
  memset(f, 0, sizeof(*f));
  f->mode = (uint8_t)mode;
  size_t dsize = machine_bytes > sizeof(VerinRtHeader) ? (size_t)(machine_bytes - sizeof(VerinRtHeader)) : 0;
  f->durable_size = dsize;
  if (dsize > 0) {
    f->saved_durable = (uint8_t*)malloc(dsize);
    memcpy(f->saved_durable, ((const uint8_t*)h) + sizeof(VerinRtHeader), dsize);
    const VerinVal* vals = (const VerinVal*)f->saved_durable;
    size_t nvals = dsize / sizeof(VerinVal);
    for (size_t i = 0; i < nvals; i++) {
      verin_retain_durable(vals[i]);
    }
  }
}

void verin_tx_commit(VerinRtHeader* h) {
  if (h->extra && h->extra->tx_len > 0) h->extra->tx_stack[h->extra->tx_len - 1u].committed = 1;
}

void verin_tx_rollback(VerinRtHeader* h, VerinVal reason) {
  if (h->extra && h->extra->tx_len > 0) {
    VerinTxFrame* f = &h->extra->tx_stack[h->extra->tx_len - 1u];
    f->failed = 1;
    VerinStr* s = verin_val_to_sstr(h, reason);
    size_t n = s->len < sizeof(f->error) - 1 ? s->len : sizeof(f->error) - 1;
    if (n > 0) memcpy(f->error, s->ptr, n);
    f->error[n] = '\0';
  }
}

VerinVal verin_tx_end(VerinRtHeader* h, VerinVal val, uint64_t machine_bytes) {
  (void)machine_bytes;
  if (!h->extra || h->extra->tx_len == 0) {
    VerinVal r = verin_rec_new(h);
    verin_rec_set_lit(h, r, "ok", 2, VERIN_TRUE);
    verin_rec_set_lit(h, r, "committed", 9, VERIN_TRUE);
    verin_rec_set_lit(h, r, "rolledBack", 10, VERIN_FALSE);
    verin_rec_set_lit(h, r, "value", 5, val);
    return r;
  }
  VerinTxFrame f = h->extra->tx_stack[--h->extra->tx_len];
  bool should_commit = (f.mode == 0) ? !f.failed : (f.committed && !f.failed);
  if (f.saved_durable && f.durable_size > 0) {
    VerinVal* cur_vals = (VerinVal*)(((uint8_t*)h) + sizeof(VerinRtHeader));
    const VerinVal* saved_vals = (const VerinVal*)f.saved_durable;
    size_t nvals = f.durable_size / sizeof(VerinVal);
    if (!should_commit) {
      for (size_t i = 0; i < nvals; i++) {
        if (cur_vals[i] != saved_vals[i]) {
          verin_defer_push(h, cur_vals[i]);
        } else {
          verin_unretain_live(h, saved_vals[i]);
        }
      }
      memcpy(cur_vals, saved_vals, f.durable_size);
    } else {
      for (size_t i = 0; i < nvals; i++) {
        if (cur_vals[i] != saved_vals[i]) {
          verin_defer_push(h, saved_vals[i]);
        } else {
          verin_unretain_live(h, saved_vals[i]);
        }
      }
    }
  }
  free(f.saved_durable);
  VerinVal r = verin_rec_new(h);
  if (!should_commit) {
    const char* err = f.error[0] ? f.error : (f.mode == 1 ? "sandbox discarded" : "rollback");
    verin_rec_set_lit(h, r, "ok", 2, VERIN_FALSE);
    verin_rec_set_lit(h, r, "committed", 9, VERIN_FALSE);
    verin_rec_set_lit(h, r, "rolledBack", 10, VERIN_TRUE);
    verin_rec_set_lit(h, r, "error", 5, verin_str_lit(h, err, (uint32_t)strlen(err)));
  } else {
    verin_rec_set_lit(h, r, "ok", 2, VERIN_TRUE);
    verin_rec_set_lit(h, r, "committed", 9, VERIN_TRUE);
    verin_rec_set_lit(h, r, "rolledBack", 10, VERIN_FALSE);
    verin_rec_set_lit(h, r, "value", 5, val);
  }
  return r;
}

int32_t verin_check_propagate(VerinRtHeader* h, VerinVal val, int32_t mode) {
  if (!verin_is_rec_v(val)) return 0;
  VerinVal okv = verin_get_prop_lit(h, val, "ok", 2);
  if (okv != VERIN_FALSE) return 0;
  if (mode == 1) verin_tx_rollback(h, verin_get_prop_lit(h, val, "error", 5));
  return 1;
}

/* Native postpone queue & FIFO replay */
void verin_postpone_event(VerinRtHeader* h, int32_t event_id) {
  VerinRtExtra* ex = verin_extra(h);
  if (ex->postponed_len >= ex->postponed_cap) {
    uint32_t ncap = ex->postponed_cap ? ex->postponed_cap * 2u : 8u;
    ex->postponed = (VerinPostponedEvent*)realloc(ex->postponed, sizeof(VerinPostponedEvent) * ncap);
    ex->postponed_cap = ncap;
  }
  VerinPostponedEvent* pe = &ex->postponed[ex->postponed_len++];
  pe->event_id = event_id;
  uint32_t n = h->event_argc < 8u ? h->event_argc : 8u;
  pe->argc = n;
  for (uint32_t i = 0; i < n; i++) pe->args[i] = verin_promote(h, h->event_args[i]);
}

int32_t verin_pop_postponed(VerinRtHeader* h, int32_t* out_event_id, VerinVal out_args[8], int32_t* out_argc) {
  if (!h->extra || h->extra->postponed_len == 0) return 0;
  VerinPostponedEvent pe = h->extra->postponed[0];
  h->extra->postponed_len--;
  if (h->extra->postponed_len > 0) {
    memmove(h->extra->postponed, h->extra->postponed + 1, sizeof(VerinPostponedEvent) * h->extra->postponed_len);
  }
  *out_event_id = pe.event_id;
  *out_argc = (int32_t)pe.argc;
  for (uint32_t i = 0; i < pe.argc; i++) out_args[i] = pe.args[i];
  return 1;
}

/* Native capabilities: pty, clock, rand, crypto, json, fs */
static uint32_t verin_base64_encode_raw(const uint8_t* p, uint32_t n, char* out, int url_safe) {
  static const char STD[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  static const char URL[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const char* T = url_safe ? URL : STD;
  uint32_t o = 0;
  uint32_t i = 0;
#if defined(__AVX2__)
  if (n >= 28u) {
    __m128i shuf128 = _mm_setr_epi8(1, 0, 2, 1, 4, 3, 5, 4, 7, 6, 8, 7, 10, 9, 11, 10);
    __m256i shuf = _mm256_broadcastsi128_si256(shuf128);
    __m256i m_ac = _mm256_set1_epi32(0x0fc0fc00);
    __m256i mul_ac = _mm256_set1_epi32(0x04000040);
    __m256i m_bd = _mm256_set1_epi32(0x003f03f0);
    __m256i mul_bd = _mm256_set1_epi32(0x01000010);
    __m256i v51 = _mm256_set1_epi8(51);
    __m256i v26 = _mm256_set1_epi8(26);
    __m256i v13 = _mm256_set1_epi8(13);
    __m128i lut128 = url_safe
      ? _mm_setr_epi8(71, -4, -4, -4, -4, -4, -4, -4, -4, -4, -4, -17, 32, 65, 0, 0)
      : _mm_setr_epi8(71, -4, -4, -4, -4, -4, -4, -4, -4, -4, -4, -19, -16, 65, 0, 0);
    __m256i lut = _mm256_broadcastsi128_si256(lut128);
    for (; i + 28u <= n; i += 24u, o += 32u) {
      __m128i lo = _mm_loadu_si128((const __m128i*)(p + i));
      __m128i hi = _mm_loadu_si128((const __m128i*)(p + i + 12));
      __m256i raw = _mm256_inserti128_si256(_mm256_castsi128_si256(lo), hi, 1);
      __m256i in = _mm256_shuffle_epi8(raw, shuf);
      __m256i t1 = _mm256_mulhi_epu16(_mm256_and_si256(in, m_ac), mul_ac);
      __m256i t3 = _mm256_mullo_epi16(_mm256_and_si256(in, m_bd), mul_bd);
      __m256i idx = _mm256_or_si256(t1, t3);
      __m256i r = _mm256_subs_epu8(idx, v51);
      __m256i less = _mm256_cmpgt_epi8(v26, idx);
      __m256i key = _mm256_or_si256(r, _mm256_and_si256(less, v13));
      _mm256_storeu_si256((__m256i*)(out + o), _mm256_add_epi8(idx, _mm256_shuffle_epi8(lut, key)));
    }
  }
#endif
#if defined(__SSSE3__)
  if (i + 16u <= n) {
    __m128i shuf = _mm_setr_epi8(1, 0, 2, 1, 4, 3, 5, 4, 7, 6, 8, 7, 10, 9, 11, 10);
    __m128i m_ac = _mm_set1_epi32(0x0fc0fc00);
    __m128i mul_ac = _mm_set1_epi32(0x04000040);
    __m128i m_bd = _mm_set1_epi32(0x003f03f0);
    __m128i mul_bd = _mm_set1_epi32(0x01000010);
    __m128i v51 = _mm_set1_epi8(51);
    __m128i v26 = _mm_set1_epi8(26);
    __m128i v13 = _mm_set1_epi8(13);
    __m128i lut = url_safe
      ? _mm_setr_epi8(71, -4, -4, -4, -4, -4, -4, -4, -4, -4, -4, -17, 32, 65, 0, 0)
      : _mm_setr_epi8(71, -4, -4, -4, -4, -4, -4, -4, -4, -4, -4, -19, -16, 65, 0, 0);
    for (; i + 16u <= n; i += 12u, o += 16u) {
      __m128i in = _mm_shuffle_epi8(_mm_loadu_si128((const __m128i*)(p + i)), shuf);
      __m128i t1 = _mm_mulhi_epu16(_mm_and_si128(in, m_ac), mul_ac);
      __m128i t3 = _mm_mullo_epi16(_mm_and_si128(in, m_bd), mul_bd);
      __m128i idx = _mm_or_si128(t1, t3);
      __m128i r = _mm_subs_epu8(idx, v51);
      __m128i less = _mm_cmpgt_epi8(v26, idx);
      __m128i key = _mm_or_si128(r, _mm_and_si128(less, v13));
      _mm_storeu_si128((__m128i*)(out + o), _mm_add_epi8(idx, _mm_shuffle_epi8(lut, key)));
    }
  }
#elif defined(__wasm_simd128__)
  if (n >= 16u) {
    v128_t ma = wasm_i32x4_splat(0x0000003f);
    v128_t mb = wasm_i32x4_splat(0x00003f00);
    v128_t mc = wasm_i32x4_splat(0x003f0000);
    v128_t md = wasm_i32x4_splat(0x3f000000);
    v128_t v51 = wasm_i8x16_splat(51);
    v128_t v26 = wasm_i8x16_splat(26);
    v128_t v13 = wasm_i8x16_splat(13);
    v128_t lut = url_safe
      ? wasm_i8x16_const(71, -4, -4, -4, -4, -4, -4, -4, -4, -4, -4, -17, 32, 65, 0, 0)
      : wasm_i8x16_const(71, -4, -4, -4, -4, -4, -4, -4, -4, -4, -4, -19, -16, 65, 0, 0);
    for (; i + 16u <= n; i += 12u, o += 16u) {
      v128_t raw = wasm_v128_load(p + i);
      v128_t in = wasm_i8x16_shuffle(raw, raw, 1, 0, 2, 1, 4, 3, 5, 4, 7, 6, 8, 7, 10, 9, 11, 10);
      v128_t a = wasm_v128_and(wasm_u32x4_shr(in, 10), ma);
      v128_t b = wasm_v128_and(wasm_i32x4_shl(in, 4), mb);
      v128_t c = wasm_v128_and(wasm_u32x4_shr(in, 6), mc);
      v128_t d = wasm_v128_and(wasm_i32x4_shl(in, 8), md);
      v128_t idx = wasm_v128_or(wasm_v128_or(a, b), wasm_v128_or(c, d));
      v128_t r = wasm_u8x16_sub_sat(idx, v51);
      v128_t less = wasm_u8x16_lt(idx, v26);
      v128_t key = wasm_v128_or(r, wasm_v128_and(less, v13));
      wasm_v128_store(out + o, wasm_i8x16_add(idx, wasm_i8x16_swizzle(lut, key)));
    }
  }
#endif
  for (; i < n; i += 3u) {
    uint32_t v = ((uint32_t)p[i]) << 16;
    if (i + 1u < n) v |= ((uint32_t)p[i + 1u]) << 8;
    if (i + 2u < n) v |= (uint32_t)p[i + 2u];
    out[o++] = T[(v >> 18) & 63u];
    out[o++] = T[(v >> 12) & 63u];
    if (i + 1u < n) out[o++] = T[(v >> 6) & 63u];
    else if (!url_safe) out[o++] = '=';
    if (i + 2u < n) out[o++] = T[v & 63u];
    else if (!url_safe) out[o++] = '=';
  }
  out[o] = '\0';
  return o;
}

/* SIMD prefix decoder: decodes leading 32B/16B clean base64 chunks into tmp (must have >= max_out + 16 slack).
   Updates *pi and *po so the caller's scalar loop handles tail/padding/invalid/whitespace. */
static inline void verin_base64_decode_simd_prefix(const char* p, uint32_t n, uint8_t* tmp, int url_safe, uint32_t* pi, uint32_t* po) {
  uint32_t i = *pi, o = *po;
#if defined(__AVX2__)
  if (n - i >= 32u) {
    __m256i vAm1 = _mm256_set1_epi8('A' - 1), vZp1 = _mm256_set1_epi8('Z' + 1), vA = _mm256_set1_epi8('A');
    __m256i vam1 = _mm256_set1_epi8('a' - 1), vzp1 = _mm256_set1_epi8('z' + 1), va = _mm256_set1_epi8('a' - 26);
    __m256i v0m1 = _mm256_set1_epi8('0' - 1), v9p1 = _mm256_set1_epi8('9' + 1), v0 = _mm256_set1_epi8(4);
    __m256i vc62 = _mm256_set1_epi8(url_safe ? '-' : '+'), vc63 = _mm256_set1_epi8(url_safe ? '_' : '/');
    __m256i v62 = _mm256_set1_epi8(62), v63 = _mm256_set1_epi8(63);
    __m256i m_ab = _mm256_set1_epi32(0x01400140);
    __m256i m_cd = _mm256_set1_epi32(0x00011000);
    __m128i pack128 = _mm_setr_epi8(2, 1, 0, 6, 5, 4, 10, 9, 8, 14, 13, 12, -1, -1, -1, -1);
    __m256i pack = _mm256_broadcastsi128_si256(pack128);
    while (i + 32u <= n) {
      __m256i in = _mm256_loadu_si256((const __m256i*)(p + i));
      __m256i is_up = _mm256_and_si256(_mm256_cmpgt_epi8(in, vAm1), _mm256_cmpgt_epi8(vZp1, in));
      __m256i is_lo = _mm256_and_si256(_mm256_cmpgt_epi8(in, vam1), _mm256_cmpgt_epi8(vzp1, in));
      __m256i is_dg = _mm256_and_si256(_mm256_cmpgt_epi8(in, v0m1), _mm256_cmpgt_epi8(v9p1, in));
      __m256i is_62 = _mm256_cmpeq_epi8(in, vc62);
      __m256i is_63 = _mm256_cmpeq_epi8(in, vc63);
      __m256i ok = _mm256_or_si256(_mm256_or_si256(is_up, is_lo), _mm256_or_si256(is_dg, _mm256_or_si256(is_62, is_63)));
      if (__builtin_expect((uint32_t)_mm256_movemask_epi8(ok) != 0xffffffffu, 0)) break;
      __m256i v = _mm256_or_si256(
        _mm256_or_si256(_mm256_and_si256(is_up, _mm256_sub_epi8(in, vA)), _mm256_and_si256(is_lo, _mm256_sub_epi8(in, va))),
        _mm256_or_si256(_mm256_and_si256(is_dg, _mm256_add_epi8(in, v0)), _mm256_or_si256(_mm256_and_si256(is_62, v62), _mm256_and_si256(is_63, v63)))
      );
      __m256i m0 = _mm256_maddubs_epi16(v, m_ab);
      __m256i m1 = _mm256_madd_epi16(m0, m_cd);
      __m256i res = _mm256_shuffle_epi8(m1, pack);
      _mm_storeu_si128((__m128i*)(tmp + o), _mm256_castsi256_si128(res));
      _mm_storeu_si128((__m128i*)(tmp + o + 12), _mm256_extracti128_si256(res, 1));
      i += 32u;
      o += 24u;
    }
  }
#endif
#if defined(__SSSE3__)
  if (i + 16u <= n) {
    __m128i vAm1 = _mm_set1_epi8('A' - 1), vZp1 = _mm_set1_epi8('Z' + 1), vA = _mm_set1_epi8('A');
    __m128i vam1 = _mm_set1_epi8('a' - 1), vzp1 = _mm_set1_epi8('z' + 1), va = _mm_set1_epi8('a' - 26);
    __m128i v0m1 = _mm_set1_epi8('0' - 1), v9p1 = _mm_set1_epi8('9' + 1), v0 = _mm_set1_epi8(4);
    __m128i vc62 = _mm_set1_epi8(url_safe ? '-' : '+'), vc63 = _mm_set1_epi8(url_safe ? '_' : '/');
    __m128i v62 = _mm_set1_epi8(62), v63 = _mm_set1_epi8(63);
    __m128i m_ab = _mm_set1_epi32(0x01400140);
    __m128i m_cd = _mm_set1_epi32(0x00011000);
    __m128i pack = _mm_setr_epi8(2, 1, 0, 6, 5, 4, 10, 9, 8, 14, 13, 12, -1, -1, -1, -1);
    while (i + 16u <= n) {
      __m128i in = _mm_loadu_si128((const __m128i*)(p + i));
      __m128i is_up = _mm_and_si128(_mm_cmpgt_epi8(in, vAm1), _mm_cmpgt_epi8(vZp1, in));
      __m128i is_lo = _mm_and_si128(_mm_cmpgt_epi8(in, vam1), _mm_cmpgt_epi8(vzp1, in));
      __m128i is_dg = _mm_and_si128(_mm_cmpgt_epi8(in, v0m1), _mm_cmpgt_epi8(v9p1, in));
      __m128i is_62 = _mm_cmpeq_epi8(in, vc62);
      __m128i is_63 = _mm_cmpeq_epi8(in, vc63);
      __m128i ok = _mm_or_si128(_mm_or_si128(is_up, is_lo), _mm_or_si128(is_dg, _mm_or_si128(is_62, is_63)));
      if (__builtin_expect(_mm_movemask_epi8(ok) != 0xffff, 0)) break;
      __m128i v = _mm_or_si128(
        _mm_or_si128(_mm_and_si128(is_up, _mm_sub_epi8(in, vA)), _mm_and_si128(is_lo, _mm_sub_epi8(in, va))),
        _mm_or_si128(_mm_and_si128(is_dg, _mm_add_epi8(in, v0)), _mm_or_si128(_mm_and_si128(is_62, v62), _mm_and_si128(is_63, v63)))
      );
      __m128i m0 = _mm_maddubs_epi16(v, m_ab);
      __m128i m1 = _mm_madd_epi16(m0, m_cd);
      _mm_storeu_si128((__m128i*)(tmp + o), _mm_shuffle_epi8(m1, pack));
      i += 16u;
      o += 12u;
    }
  }
#elif defined(__wasm_simd128__)
  if (i + 16u <= n) {
    v128_t vA = wasm_i8x16_splat('A'), va = wasm_i8x16_splat('a'), v26 = wasm_i8x16_splat(26);
    v128_t v0 = wasm_i8x16_splat('0'), v10 = wasm_i8x16_splat(10);
    v128_t va_off = wasm_i8x16_splat('a' - 26), v0_off = wasm_i8x16_splat(4);
    v128_t vc62 = wasm_i8x16_splat(url_safe ? '-' : '+'), vc63 = wasm_i8x16_splat(url_safe ? '_' : '/');
    v128_t v62 = wasm_i8x16_splat(62), v63 = wasm_i8x16_splat(63);
    v128_t mlo16 = wasm_i32x4_splat(0x003f003f), mlo32 = wasm_i32x4_splat(0x0000ffff);
    while (i + 16u <= n) {
      v128_t in = wasm_v128_load(p + i);
      v128_t is_up = wasm_u8x16_lt(wasm_i8x16_sub(in, vA), v26);
      v128_t is_lo = wasm_u8x16_lt(wasm_i8x16_sub(in, va), v26);
      v128_t is_dg = wasm_u8x16_lt(wasm_i8x16_sub(in, v0), v10);
      v128_t is_62 = wasm_i8x16_eq(in, vc62);
      v128_t is_63 = wasm_i8x16_eq(in, vc63);
      v128_t ok = wasm_v128_or(wasm_v128_or(is_up, is_lo), wasm_v128_or(is_dg, wasm_v128_or(is_62, is_63)));
      if (wasm_i8x16_bitmask(ok) != 0xffff) break;
      v128_t v = wasm_v128_or(
        wasm_v128_or(wasm_v128_and(is_up, wasm_i8x16_sub(in, vA)), wasm_v128_and(is_lo, wasm_i8x16_sub(in, va_off))),
        wasm_v128_or(wasm_v128_and(is_dg, wasm_i8x16_add(in, v0_off)), wasm_v128_or(wasm_v128_and(is_62, v62), wasm_v128_and(is_63, v63)))
      );
      v128_t m0 = wasm_i16x8_add(wasm_i16x8_shl(wasm_v128_and(v, mlo16), 6), wasm_u16x8_shr(v, 8));
      v128_t m1 = wasm_i32x4_add(wasm_i32x4_shl(wasm_v128_and(m0, mlo32), 12), wasm_u32x4_shr(m0, 16));
      wasm_v128_store(tmp + o, wasm_i8x16_shuffle(m1, m1, 2, 1, 0, 6, 5, 4, 10, 9, 8, 14, 13, 12, 0, 0, 0, 0));
      i += 16u;
      o += 12u;
    }
  }
#else
  (void)p; (void)n; (void)tmp; (void)url_safe;
#endif
  *pi = i;
  *po = o;
}

static VerinVal verin_base64_encode(VerinRtHeader* h, VerinStr* s) {
  uint32_t out_len = ((s->len + 2u) / 3u) * 4u;
  char* buf = (char*)verin_arena_alloc(&h->arena, (size_t)out_len + 1u);
  uint32_t o = verin_base64_encode_raw((const uint8_t*)s->ptr, s->len, buf, 0);
  return verin_tag_ptr(VERIN_TAG_STR, verin_str_alloc_arena(h, buf, o, VERIN_STR_ASCII));
}

static int b64_val(unsigned char c) {
  if (c >= 'A' && c <= 'Z') return c - 'A';
  if (c >= 'a' && c <= 'z') return c - 'a' + 26;
  if (c >= '0' && c <= '9') return c - '0' + 52;
  if (c == '+' || c == '-') return 62;
  if (c == '/' || c == '_') return 63;
  return -1;
}

static VerinVal verin_base64_decode(VerinRtHeader* h, VerinStr* s) {
  uint32_t max_len = (s->len / 4u + 1u) * 3u;
  char* buf = (char*)verin_arena_alloc(&h->arena, (size_t)max_len + 16u);
  uint32_t i = 0, o = 0;
  verin_base64_decode_simd_prefix(s->ptr, s->len, (uint8_t*)buf, 0, &i, &o);
  uint32_t val = 0;
  int bits = -8;
  for (; i < s->len; i++) {
    unsigned char ch = (unsigned char)s->ptr[i];
    if (ch == '=') break;
    int d = b64_val(ch);
    if (d < 0) continue;
    val = (val << 6) | (uint32_t)d;
    bits += 6;
    if (bits >= 0) {
      buf[o++] = (char)((val >> bits) & 0xffu);
      bits -= 8;
    }
  }
  buf[o] = '\0';
  return verin_tag_ptr(VERIN_TAG_STR, verin_str_alloc_arena(h, buf, o, is_all_ascii(buf, o) ? VERIN_STR_ASCII : 0u));
}

#include "verin_s2_rt.inc"

VerinVal verin_cap_call(VerinRtHeader* h, const char* ns, uint32_t ns_len, const char* fn, uint32_t fn_len, VerinVal args_list) {
  VerinList* args = verin_is_list_v(args_list) ? verin_as_list(args_list) : NULL;
  VerinVal s2_out = VERIN_NULL;
  if (verin_s2_cap_call(h, ns, ns_len, fn, fn_len, args, &s2_out)) return s2_out;
  uint32_t n = args ? args->len : 0;
  VerinVal a0 = n > 0 ? args->items[0] : VERIN_NULL;
  VerinVal a1 = n > 1 ? args->items[1] : VERIN_NULL;

  if (ns_len == 4 && memcmp(ns, "host", 4) == 0) {
    VerinRtExtra* ex = verin_extra(h);
    if (fn_len == 7 && memcmp(fn, "traceId", 7) == 0) {
      return verin_tag_ptr(VERIN_TAG_STR, verin_str_copy_arena(h, ex->trace_id, 32));
    }
    if (fn_len == 3 && memcmp(fn, "seq", 3) == 0) {
      return verin_box_f64((double)ex->transition_seq);
    }
    if (fn_len == 14 && memcmp(fn, "idempotencyKey", 14) == 0) {
      char buf[256];
      int k;
      if (n > 0 && !verin_is_null(a0)) {
        VerinStr* lbl = verin_val_to_sstr(h, a0);
        uint32_t llen = lbl->len > 180 ? 180 : lbl->len;
        k = snprintf(buf, sizeof(buf), "%s:%llu:%.*s",
                     ex->trace_id, (unsigned long long)ex->transition_seq, (int)llen, lbl->ptr);
      } else {
        k = snprintf(buf, sizeof(buf), "%s:%llu",
                     ex->trace_id, (unsigned long long)ex->transition_seq);
      }
      if (k < 0) k = 0;
      return verin_tag_ptr(VERIN_TAG_STR, verin_str_copy_arena(h, buf, (uint32_t)k));
    }
  }
  if (ns_len == 3 && memcmp(ns, "pty", 3) == 0) {
    VerinStr* s = verin_val_to_sstr(h, a0);
    if (s->len > 0) fwrite(s->ptr, 1, s->len, stdout);
    if (fn_len == 7 && memcmp(fn, "writeln", 7) == 0) putchar('\n');
    return VERIN_NULL;
  }
  if (ns_len == 5 && memcmp(ns, "clock", 5) == 0) {
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    double ms = (double)ts.tv_sec * 1000.0 + (double)(ts.tv_nsec / 1000000L);
    if (fn_len == 3 && memcmp(fn, "now", 3) == 0) return verin_box_f64(ms);
    if (fn_len == 3 && memcmp(fn, "iso", 3) == 0) {
      struct tm tm_utc;
      gmtime_r(&ts.tv_sec, &tm_utc);
      char buf[40];
      int k = snprintf(buf, sizeof(buf), "%04d-%02d-%02dT%02d:%02d:%02d.%03ldZ",
                       tm_utc.tm_year + 1900, tm_utc.tm_mon + 1, tm_utc.tm_mday,
                       tm_utc.tm_hour, tm_utc.tm_min, tm_utc.tm_sec, ts.tv_nsec / 1000000L);
      return verin_tag_ptr(VERIN_TAG_STR, verin_str_copy_arena(h, buf, (uint32_t)k));
    }
  }
  if (ns_len == 4 && memcmp(ns, "rand", 4) == 0) {
    VerinRtExtra* ex = verin_extra(h);
    uint64_t x = ex->rng_state;
    x ^= x << 13; x ^= x >> 7; x ^= x << 17;
    ex->rng_state = x;
    double u = (double)(x >> 11) * (1.0 / 9007199254740992.0);
    if (fn_len == 5 && memcmp(fn, "float", 5) == 0) return verin_box_f64(u);
    if (fn_len == 3 && memcmp(fn, "int", 3) == 0) {
      double lo = n > 0 ? verin_unbox_f64(a0) : 0.0;
      double hi = n > 1 ? verin_unbox_f64(a1) : 100.0;
      return verin_box_f64(floor(lo + u * (hi - lo + 1.0)));
    }
  }
  if (ns_len == 6 && memcmp(ns, "crypto", 6) == 0) {
    if (fn_len == 6 && memcmp(fn, "sha256", 6) == 0) {
      VerinStr* s = verin_val_to_sstr(h, a0);
      char hex[65];
      verin_sha256_hex((const uint8_t*)s->ptr, s->len, hex);
      return verin_tag_ptr(VERIN_TAG_STR, verin_str_copy_arena(h, hex, 64));
    }
    if (fn_len == 2 && memcmp(fn, "eq", 2) == 0) {
      VerinStr* sa = verin_val_to_sstr(h, a0);
      VerinStr* sb = verin_val_to_sstr(h, a1);
      if (sa->len != sb->len) return VERIN_FALSE;
      volatile uint8_t diff = 0;
      for (uint32_t i = 0; i < sa->len; i++) diff |= (uint8_t)(sa->ptr[i] ^ sb->ptr[i]);
      return diff == 0 ? VERIN_TRUE : VERIN_FALSE;
    }
    if (fn_len == 12 && memcmp(fn, "base64Encode", 12) == 0) {
      return verin_base64_encode(h, verin_val_to_sstr(h, a0));
    }
    if (fn_len == 12 && memcmp(fn, "base64Decode", 12) == 0) {
      return verin_base64_decode(h, verin_val_to_sstr(h, a0));
    }
    if (fn_len == 10 && memcmp(fn, "hmacSha256", 10) == 0) {
      VerinStr* sk = verin_val_to_sstr(h, a0);
      VerinStr* sm = verin_val_to_sstr(h, a1);
      char hex[65];
      verin_hmac_sha256_hex((const uint8_t*)sk->ptr, sk->len, (const uint8_t*)sm->ptr, sm->len, hex);
      return verin_tag_ptr(VERIN_TAG_STR, verin_str_copy_arena(h, hex, 64));
    }
  }
#if defined(__GNUC__) || defined(__clang__)
extern VerinVal verin_posix_cap_call(
  VerinRtHeader* h,
  const char* ns,
  uint32_t ns_len,
  const char* fn,
  uint32_t fn_len,
  VerinVal args_list
) __attribute__((weak));
#endif

  if (ns_len == 4 && memcmp(ns, "json", 4) == 0) {
    if (fn_len == 6 && memcmp(fn, "encode", 6) == 0) return verin_json_encode(h, a0);
    if (fn_len == 6 && memcmp(fn, "decode", 6) == 0) return verin_json_decode(h, a0);
  }
#if defined(__GNUC__) || defined(__clang__)
  if (verin_posix_cap_call) {
    return verin_posix_cap_call(h, ns, ns_len, fn, fn_len, args_list);
  }
#endif
  return VERIN_NULL;
}

/* ===================== Opaque FFI Helpers (save / restore / clone / emits) ===================== */

VERIN_API int32_t verin_str_copy_out(VerinVal sv, uint8_t* out_buf, size_t cap, size_t* out_len) {
  if (!verin_is_str(sv)) {
    if (out_len) *out_len = 0;
    return -1;
  }
  VerinStr* s = verin_as_str(sv);
  size_t need = (size_t)s->len;
  if (out_len) *out_len = need;
  if (!out_buf || cap < need) return -5;
  if (need > 0) memcpy(out_buf, s->ptr, need);
  if (cap > need) out_buf[need] = '\0';
  return 0;
}

VERIN_API void verin_restore_slot(VerinRtHeader* h, VerinVal* slot, VerinVal val) {
  if (verin_is_tbuf_v(*slot) && verin_is_list_v(val)) {
    VerinTypedBuf* cur = verin_as_tbuf(*slot);
    VerinList* l = verin_as_list(val);
    if (cur->flags & VERIN_TBUF_BITSET) {
      VerinVal bs = verin_bitset_new(h, (int32_t)cur->len);
      VerinTypedBuf* ntb = verin_as_tbuf(bs);
      for (uint32_t i = 0; i < l->len; i++) {
        int32_t bit = verin_unbox_i32(l->items[i]);
        if (bit >= 0 && (uint32_t)bit < ntb->len) {
          uint64_t* words = (uint64_t*)ntb->data;
          words[(uint32_t)bit >> 6] |= (1ULL << ((uint32_t)bit & 63u));
        }
      }
      verin_store_durable(h, slot, bs);
      return;
    }
    int32_t n = (int32_t)l->len;
    VerinVal tbv = verin_tbuf_new(h, (int32_t)cur->elem_kind, n, n, 0, VERIN_NULL);
    for (int32_t i = 0; i < n; i++) {
      verin_tbuf_set_i32(h, tbv, i, l->items[i]);
    }
    verin_store_durable(h, slot, tbv);
    return;
  }
  verin_store_durable(h, slot, val);
}

VERIN_API VerinVal verin_clone_durable(VerinRtHeader* dst_h, VerinVal v) {
  (void)dst_h;
  if (v < VERIN_TAG_STR) return v;
  if (verin_is_str(v)) {
    VerinStr* s = verin_as_str(v);
    if (s->flags & VERIN_STR_STATIC) return v;
    VerinStr* hs = (VerinStr*)malloc(sizeof(VerinStr) + (size_t)s->len + 1u + VERIN_SIMD_GUARD);
    if (!hs) abort();
    char* data = (char*)(hs + 1);
    if (s->len > 0) memcpy(data, s->ptr, s->len);
    memset(data + s->len, 0, 1u + VERIN_SIMD_GUARD);
    hs->rc = 1;
    hs->len = s->len;
    hs->flags = s->flags & ~(VERIN_STR_ARENA | VERIN_STR_BUILDER);
    hs->hash = s->hash;
    hs->ptr = data;
    return verin_tag_ptr(VERIN_TAG_STR, hs);
  }
  if (verin_is_list_v(v)) {
    VerinList* l = verin_as_list(v);
    VerinList* hl = (VerinList*)malloc(sizeof(VerinList));
    if (!hl) abort();
    hl->rc = 1;
    hl->len = l->len;
    hl->cap = l->len > 8u ? l->len : 8u;
    hl->flags = 0;
    hl->items = (VerinVal*)malloc(sizeof(VerinVal) * hl->cap);
    if (!hl->items) abort();
    for (uint32_t i = 0; i < l->len; i++) hl->items[i] = verin_clone_durable(dst_h, l->items[i]);
    return verin_tag_ptr(VERIN_TAG_LIST, hl);
  }
  if (verin_is_rec_v(v)) {
    VerinRec* r = verin_as_rec(v);
    if (r->flags & VERIN_REC_FLAT) {
      VerinRec* hr = (VerinRec*)malloc(sizeof(VerinRec) + sizeof(VerinRecEntry) * r->len);
      if (!hr) abort();
      VerinRecEntry* ent = (VerinRecEntry*)(hr + 1);
      hr->rc = 1;
      hr->len = r->len;
      hr->used = r->len;
      hr->cap = r->len;
      hr->flags = VERIN_REC_FLAT | VERIN_REC_INLINE;
      hr->entries = ent;
      for (uint32_t i = 0; i < r->len; i++) {
        ent[i].key = verin_as_str(verin_clone_durable(dst_h, verin_tag_ptr(VERIN_TAG_STR, r->entries[i].key)));
        ent[i].val = verin_clone_durable(dst_h, r->entries[i].val);
        ent[i].hash = r->entries[i].hash;
        ent[i].state = 1;
      }
      return verin_tag_ptr(VERIN_TAG_REC, hr);
    }
    VerinRec* hr = (VerinRec*)malloc(sizeof(VerinRec));
    if (!hr) abort();
    hr->rc = 1;
    hr->len = r->len;
    hr->used = r->len;
    hr->cap = r->cap;
    hr->flags = r->flags & ~(VERIN_STR_ARENA | VERIN_REC_INLINE);
    hr->entries = (VerinRecEntry*)calloc(r->cap, sizeof(VerinRecEntry));
    if (!hr->entries) abort();
    uint32_t mask = r->cap - 1u;
    for (uint32_t i = 0; i < r->cap; i++) {
      if (r->entries[i].state == 1) {
        uint32_t slot = r->entries[i].hash & mask;
        while (hr->entries[slot].state == 1) slot = (slot + 1u) & mask;
        hr->entries[slot].key = verin_as_str(verin_clone_durable(dst_h, verin_tag_ptr(VERIN_TAG_STR, r->entries[i].key)));
        hr->entries[slot].val = verin_clone_durable(dst_h, r->entries[i].val);
        hr->entries[slot].hash = r->entries[i].hash;
        hr->entries[slot].state = 1;
      }
    }
    return verin_tag_ptr(VERIN_TAG_REC, hr);
  }
  if (verin_is_struct_v(v)) {
    VerinStruct* st = verin_as_struct(v);
    uint32_t nf = st->desc->nfields;
    VerinStruct* hs = (VerinStruct*)malloc(sizeof(VerinStruct) + sizeof(VerinVal) * (size_t)nf);
    if (!hs) abort();
    hs->rc = 1;
    hs->flags = 0;
    hs->desc = st->desc;
    for (uint32_t i = 0; i < nf; i++) hs->fields[i] = verin_clone_durable(dst_h, st->fields[i]);
    return verin_tag_ptr(VERIN_TAG_STRUCT, hs);
  }
  if (verin_is_tbuf_v(v)) {
    VerinTypedBuf* tb = verin_as_tbuf(v);
    VerinTypedBuf* ht = (VerinTypedBuf*)malloc(sizeof(VerinTypedBuf));
    if (!ht) abort();
    ht->rc = 1;
    ht->len = tb->len;
    ht->cap = tb->cap > tb->len ? tb->cap : tb->len;
    ht->flags = tb->flags & ~(VERIN_STR_ARENA | VERIN_TBUF_SLICE);
    ht->elem_kind = tb->elem_kind;
    ht->elem_size = tb->elem_size;
    ht->_pad = 0;
    size_t byte_cap = (tb->flags & VERIN_TBUF_BITSET)
                        ? (((size_t)ht->cap + 63u) >> 6) * sizeof(uint64_t)
                        : (size_t)ht->cap * (size_t)tb->elem_size;
    size_t byte_len = (tb->flags & VERIN_TBUF_BITSET)
                        ? (((size_t)tb->len + 63u) >> 6) * sizeof(uint64_t)
                        : (size_t)tb->len * (size_t)tb->elem_size;
    if (byte_cap == 0) byte_cap = 8;
    ht->data = (uint8_t*)verin_simd_calloc(byte_cap + VERIN_SIMD_GUARD);
    if (!ht->data) abort();
    if (tb->elem_kind == VERIN_ELEM_VAL) {
      const VerinVal* src_vals = (const VerinVal*)tb->data;
      VerinVal* dst_vals = (VerinVal*)ht->data;
      for (uint32_t i = 0; i < tb->len; i++) dst_vals[i] = verin_clone_durable(dst_h, src_vals[i]);
    } else if (byte_len > 0 && tb->data) {
      memcpy(ht->data, tb->data, byte_len);
    }
    return verin_tag_ptr(VERIN_TAG_TBUF, ht);
  }
  return v;
}

VERIN_API void verin_rt_clone_header(VerinRtHeader* dst, const VerinRtHeader* src) {
  if (!dst || !src) return;
  dst->state_id = src->state_id;
  dst->fuel_remaining = src->fuel_remaining;
  dst->fuel_limit = src->fuel_limit;
  dst->pending_target_id = -1;
  dst->done = src->done;
  dst->check_invariants = src->check_invariants;
  dst->record_journal = src->record_journal;
  dst->lazy_snapshots = src->lazy_snapshots;
  dst->transition_seq = src->transition_seq;
  dst->output = verin_clone_durable(dst, src->output);
}

VERIN_API uint32_t verin_rt_emit_count(const VerinRtHeader* h) {
  return h ? h->emits.len : 0u;
}

VERIN_API void verin_rt_clear_emits(VerinRtHeader* h) {
  if (h) h->emits.len = 0u;
}

VERIN_API int32_t verin_rt_emit_json(VerinRtHeader* h, uint8_t* out_buf, size_t cap, size_t* out_len) {
  if (!h) {
    if (out_len) *out_len = 0;
    return -1;
  }
  char stack[256];
  VerinStrBuf sb = { stack, 0, sizeof(stack), false };
  sb_append(&sb, "[", 1);
  for (uint32_t i = 0; i < h->emits.len; i++) {
    if (i > 0) sb_append(&sb, ",", 1);
    const VerinEmit* em = &h->emits.items[i];
    sb_append(&sb, "{\"port\":\"", 9);
    for (uint32_t j = 0; j < em->port_len; j++) {
      char c = em->port[j];
      if (c == '"') sb_append(&sb, "\\\"", 2);
      else if (c == '\\') sb_append(&sb, "\\\\", 2);
      else sb_append(&sb, &c, 1);
    }
    sb_append(&sb, "\",\"args\":[", 10);
    for (uint32_t a = 0; a < em->argc; a++) {
      if (a > 0) sb_append(&sb, ",", 1);
      sb_append_json(&sb, em->args[a]);
    }
    sb_append(&sb, "]}", 2);
  }
  sb_append(&sb, "]", 1);
  if (out_len) *out_len = sb.len;
  int32_t rc = 0;
  if (!out_buf || cap < sb.len) {
    rc = -5;
  } else {
    if (sb.len > 0) memcpy(out_buf, sb.buf, sb.len);
    if (cap > sb.len) out_buf[sb.len] = '\0';
  }
  if (sb.on_heap) free(sb.buf);
  return rc;
}

/* ===================== Cancellation, Deadlines (`within`) & Cap Attenuation ===================== */

#if defined(__GNUC__) || defined(__clang__)
extern int64_t verin_posix_monotonic_ns(void) __attribute__((weak));
#endif

VERIN_API void verin_rt_set_cancel(VerinRtHeader* h, VerinCancelToken* tok) {
  if (!h) return;
  if (!tok && !h->extra) return;
  verin_extra(h)->cancel = tok;
}

VERIN_API VerinCancelToken* verin_rt_get_cancel(const VerinRtHeader* h) {
  return (h && h->extra) ? h->extra->cancel : NULL;
}

VERIN_API void verin_rt_set_cap_attenuation(VerinRtHeader* h, const VerinCapAttenuation* cap) {
  if (!h) return;
  if (!cap && !h->extra) return;
  verin_extra(h)->cap_attenuation = cap;
}

VERIN_API const VerinCapAttenuation* verin_rt_get_cap_attenuation(const VerinRtHeader* h) {
  return (h && h->extra) ? h->extra->cap_attenuation : NULL;
}

VERIN_API void verin_rt_set_proc_limits(VerinRtHeader* h, uint32_t stderr_tail_bytes, uint32_t kill_grace_ms) {
  if (!h) return;
  VerinRtExtra* ex = verin_extra(h);
  ex->stderr_tail_bytes = stderr_tail_bytes;
  ex->kill_grace_ms = kill_grace_ms;
}

VERIN_API int64_t verin_rt_within_push_ms(VerinRtHeader* h, double timeout_ms) {
  if (!h) return 0;
  VerinRtExtra* ex = verin_extra(h);
  int64_t prev = ex->within_deadline_ns;
  if (timeout_ms > 0.0) {
    int64_t now_ns = 0;
#if defined(__GNUC__) || defined(__clang__)
    if (verin_posix_monotonic_ns) now_ns = verin_posix_monotonic_ns();
#endif
    if (now_ns > 0) {
      int64_t add_ns = (int64_t)(timeout_ms * 1000000.0);
      if (add_ns < 1000000LL) add_ns = 1000000LL;
      int64_t next_dl = now_ns + add_ns;
      if (prev <= 0 || next_dl < prev) {
        ex->within_deadline_ns = next_dl;
      }
    }
  }
  return prev;
}

VERIN_API void verin_val_release(VerinVal v) {
  verin_release(v);
}

VERIN_API void verin_defer_release(VerinRtHeader* h, VerinVal v) {
  if (!h) {
    verin_release(v);
    return;
  }
  verin_defer_push(h, v);
}

VERIN_API int32_t verin_is_shared(VerinVal v) {
  if (v < VERIN_TAG_STR) return 1;
  if (verin_is_str(v)) {
    uint32_t fl = verin_as_str(v)->flags;
    return (fl & (VERIN_FLAG_SHARED | VERIN_STR_STATIC)) ? 1 : 0;
  }
  if (verin_is_list_v(v)) return (verin_as_list(v)->flags & VERIN_FLAG_SHARED) ? 1 : 0;
  if (verin_is_rec_v(v)) return (verin_as_rec(v)->flags & VERIN_FLAG_SHARED) ? 1 : 0;
  if (verin_is_struct_v(v)) return (verin_as_struct(v)->flags & VERIN_FLAG_SHARED) ? 1 : 0;
  if (verin_is_tbuf_v(v)) return (verin_as_tbuf(v)->flags & VERIN_FLAG_SHARED) ? 1 : 0;
  return 0;
}

VERIN_API VerinVal verin_freeze_shared(VerinRtHeader* h, VerinVal v) {
  (void)h;
  if (v < VERIN_TAG_STR) return v;
  if (verin_is_str(v)) {
    VerinStr* s = verin_as_str(v);
    if (s->flags & VERIN_STR_STATIC) return v;
    if (s->flags & VERIN_FLAG_SHARED) {
      __atomic_fetch_add(&s->rc, 1u, __ATOMIC_RELAXED);
      return v;
    }
    VerinStr* hs = (VerinStr*)malloc(sizeof(VerinStr) + (size_t)s->len + 1u + VERIN_SIMD_GUARD);
    if (!hs) abort();
    char* data = (char*)(hs + 1);
    if (s->len > 0) memcpy(data, s->ptr, s->len);
    memset(data + s->len, 0, 1u + VERIN_SIMD_GUARD);
    hs->rc = 1;
    hs->len = s->len;
    hs->flags = (s->flags & ~(VERIN_STR_ARENA | VERIN_STR_BUILDER)) | VERIN_FLAG_SHARED;
    hs->hash = s->hash ? s->hash : fnv1a_32(data, s->len);
    hs->ptr = data;
    return verin_tag_ptr(VERIN_TAG_STR, hs);
  }
  if (verin_is_list_v(v)) {
    VerinList* l = verin_as_list(v);
    if (l->flags & VERIN_FLAG_SHARED) {
      __atomic_fetch_add(&l->rc, 1u, __ATOMIC_RELAXED);
      return v;
    }
    VerinList* hl = (VerinList*)malloc(sizeof(VerinList));
    if (!hl) abort();
    hl->rc = 1;
    hl->len = l->len;
    hl->cap = l->len > 8u ? l->len : 8u;
    hl->flags = VERIN_FLAG_SHARED;
    hl->items = (VerinVal*)malloc(sizeof(VerinVal) * hl->cap);
    if (!hl->items) abort();
    for (uint32_t i = 0; i < l->len; i++) hl->items[i] = verin_freeze_shared(h, l->items[i]);
    return verin_tag_ptr(VERIN_TAG_LIST, hl);
  }
  if (verin_is_rec_v(v)) {
    VerinRec* r = verin_as_rec(v);
    if (r->flags & VERIN_FLAG_SHARED) {
      __atomic_fetch_add(&r->rc, 1u, __ATOMIC_RELAXED);
      return v;
    }
    if (r->flags & VERIN_REC_FLAT) {
      VerinRec* hr = (VerinRec*)malloc(sizeof(VerinRec) + sizeof(VerinRecEntry) * r->len);
      if (!hr) abort();
      VerinRecEntry* ent = (VerinRecEntry*)(hr + 1);
      hr->rc = 1;
      hr->len = r->len;
      hr->used = r->len;
      hr->cap = r->len;
      hr->flags = VERIN_REC_FLAT | VERIN_REC_INLINE | VERIN_FLAG_SHARED;
      hr->entries = ent;
      for (uint32_t i = 0; i < r->len; i++) {
        VerinVal fk = verin_freeze_shared(h, verin_tag_ptr(VERIN_TAG_STR, r->entries[i].key));
        ent[i].key = verin_as_str(fk);
        ent[i].val = verin_freeze_shared(h, r->entries[i].val);
        ent[i].hash = ent[i].key->hash;
        ent[i].state = 1;
      }
      return verin_tag_ptr(VERIN_TAG_REC, hr);
    }
    VerinRec* hr = (VerinRec*)malloc(sizeof(VerinRec));
    if (!hr) abort();
    hr->rc = 1;
    hr->len = r->len;
    hr->used = r->len;
    hr->cap = r->cap;
    hr->flags = (r->flags & ~(VERIN_STR_ARENA | VERIN_REC_INLINE)) | VERIN_FLAG_SHARED;
    hr->entries = (VerinRecEntry*)calloc(r->cap, sizeof(VerinRecEntry));
    if (!hr->entries) abort();
    uint32_t mask = r->cap - 1u;
    for (uint32_t i = 0; i < r->cap; i++) {
      if (r->entries[i].state == 1) {
        VerinVal fk = verin_freeze_shared(h, verin_tag_ptr(VERIN_TAG_STR, r->entries[i].key));
        VerinStr* fks = verin_as_str(fk);
        uint32_t slot = fks->hash & mask;
        while (hr->entries[slot].state == 1) slot = (slot + 1u) & mask;
        hr->entries[slot].key = fks;
        hr->entries[slot].val = verin_freeze_shared(h, r->entries[i].val);
        hr->entries[slot].hash = fks->hash;
        hr->entries[slot].state = 1;
      }
    }
    return verin_tag_ptr(VERIN_TAG_REC, hr);
  }
  if (verin_is_struct_v(v)) {
    VerinStruct* st = verin_as_struct(v);
    if (st->flags & VERIN_FLAG_SHARED) {
      __atomic_fetch_add(&st->rc, 1u, __ATOMIC_RELAXED);
      return v;
    }
    uint32_t nf = st->desc->nfields;
    VerinStruct* hs = (VerinStruct*)malloc(sizeof(VerinStruct) + sizeof(VerinVal) * (size_t)nf);
    if (!hs) abort();
    hs->rc = 1;
    hs->flags = VERIN_FLAG_SHARED;
    hs->desc = st->desc;
    for (uint32_t i = 0; i < nf; i++) hs->fields[i] = verin_freeze_shared(h, st->fields[i]);
    return verin_tag_ptr(VERIN_TAG_STRUCT, hs);
  }
  if (verin_is_tbuf_v(v)) {
    VerinTypedBuf* tb = verin_as_tbuf(v);
    if (tb->flags & VERIN_FLAG_SHARED) {
      __atomic_fetch_add(&tb->rc, 1u, __ATOMIC_RELAXED);
      return v;
    }
    VerinTypedBuf* ht = (VerinTypedBuf*)malloc(sizeof(VerinTypedBuf));
    if (!ht) abort();
    ht->rc = 1;
    ht->len = tb->len;
    ht->cap = tb->cap > tb->len ? tb->cap : tb->len;
    ht->flags = (tb->flags & ~(VERIN_STR_ARENA | VERIN_TBUF_SLICE)) | VERIN_FLAG_SHARED;
    ht->elem_kind = tb->elem_kind;
    ht->elem_size = tb->elem_size;
    ht->_pad = 0;
    size_t byte_cap = (tb->flags & VERIN_TBUF_BITSET)
                        ? (((size_t)ht->cap + 63u) >> 6) * sizeof(uint64_t)
                        : (size_t)ht->cap * (size_t)tb->elem_size;
    size_t byte_len = (tb->flags & VERIN_TBUF_BITSET)
                        ? (((size_t)tb->len + 63u) >> 6) * sizeof(uint64_t)
                        : (size_t)tb->len * (size_t)tb->elem_size;
    if (byte_cap == 0) byte_cap = 8;
    ht->data = (uint8_t*)verin_simd_calloc(byte_cap + VERIN_SIMD_GUARD);
    if (!ht->data) abort();
    if (tb->elem_kind == VERIN_ELEM_VAL) {
      const VerinVal* src_vals = (const VerinVal*)tb->data;
      VerinVal* dst_vals = (VerinVal*)ht->data;
      for (uint32_t i = 0; i < tb->len; i++) dst_vals[i] = verin_freeze_shared(h, src_vals[i]);
    } else if (byte_len > 0 && tb->data) {
      memcpy(ht->data, tb->data, byte_len);
    }
    return verin_tag_ptr(VERIN_TAG_TBUF, ht);
  }
  return v;
}

VERIN_API void verin_rt_set_trap_jmp(VerinRtHeader* h, void* jmp_buf_ptr) {
  if (!h) return;
  if (!jmp_buf_ptr && !h->extra) return;
  VerinRtExtra* ex = verin_extra(h);
  ex->trap_jmp = jmp_buf_ptr;
  if (jmp_buf_ptr) ex->trap_msg[0] = '\0';
}

VERIN_API const char* verin_rt_trap_msg(const VerinRtHeader* h) {
  return (h && h->extra) ? h->extra->trap_msg : "";
}

VERIN_API void verin_rt_within_pop(VerinRtHeader* h, int64_t prev_deadline_ns) {
  if (!h || !h->extra) return;
  h->extra->within_deadline_ns = prev_deadline_ns;
}
