#define _POSIX_C_SOURCE 200809L
#include "statescript_rt.h"

#include <ctype.h>
#include <math.h>
#include <regex.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#if defined(__wasm_simd128__)
#include <wasm_simd128.h>
#endif

/* ===================== Inline NaN-boxing helpers ===================== */

static inline bool ss_is_num(SsVal v) {
  return (v & SS_QNAN_MASK) != SS_QNAN_MASK;
}

static inline bool ss_is_null(SsVal v) {
  return v == SS_NULL;
}

static inline bool ss_is_bool(SsVal v) {
  return (v & SS_TAG_MASK) == SS_TAG_BOOL;
}

static inline bool ss_is_str(SsVal v) {
  return (v & SS_TAG_MASK) == SS_TAG_STR;
}

static inline bool ss_is_list_v(SsVal v) {
  return (v & SS_TAG_MASK) == SS_TAG_LIST;
}

static inline bool ss_is_rec_v(SsVal v) {
  return (v & SS_TAG_MASK) == SS_TAG_REC;
}

static inline bool ss_is_struct_v(SsVal v) {
  return (v & SS_TAG_MASK) == SS_TAG_STRUCT;
}

static inline bool ss_is_tbuf_v(SsVal v) {
  return (v & SS_TAG_MASK) == SS_TAG_TBUF;
}

static inline bool ss_is_cursor_v(SsVal v) {
  return (v & SS_TAG_MASK) == SS_TAG_CURSOR;
}

static inline SsStr* ss_as_str(SsVal v) {
  return (SsStr*)(uintptr_t)(v & SS_PTR_MASK);
}

static inline SsList* ss_as_list(SsVal v) {
  return (SsList*)(uintptr_t)(v & SS_PTR_MASK);
}

static inline SsRec* ss_as_rec(SsVal v) {
  return (SsRec*)(uintptr_t)(v & SS_PTR_MASK);
}

static inline SsStruct* ss_as_struct(SsVal v) {
  return (SsStruct*)(uintptr_t)(v & SS_PTR_MASK);
}

static inline SsTypedBuf* ss_as_tbuf(SsVal v) {
  return (SsTypedBuf*)(uintptr_t)(v & SS_PTR_MASK);
}

static inline SsCursor* ss_as_cursor(SsVal v) {
  return (SsCursor*)(uintptr_t)(v & SS_PTR_MASK);
}

static inline SsVal ss_tag_ptr(uint64_t tag, const void* p) {
  return tag | ((uint64_t)(uintptr_t)p & SS_PTR_MASK);
}

SsVal ss_box_f64(double d) {
  uint64_t u;
  memcpy(&u, &d, sizeof(u));
  if ((u & SS_QNAN_MASK) == SS_QNAN_MASK) {
    u = 0x7ff8000000000000ULL; /* canonical positive quiet NaN */
  }
  return u;
}

static __attribute__((noinline, cold)) double ss_unbox_f64_slow(SsVal v) {
  if (ss_is_bool(v)) return (v == SS_TRUE) ? 1.0 : 0.0;
  if (ss_is_null(v)) return 0.0;
  if (ss_is_str(v)) {
    SsStr* s = ss_as_str(v);
    if (s->len == 0) return 0.0;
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

double ss_unbox_f64(SsVal v) {
  if (__builtin_expect(ss_is_num(v), 1)) {
    double d;
    memcpy(&d, &v, sizeof(d));
    return d;
  }
  return ss_unbox_f64_slow(v);
}

int32_t ss_unbox_i32(SsVal v) {
  double d = ss_unbox_f64(v);
  if (!isfinite(d)) return 0;
  return (int32_t)d;
}

int32_t ss_is_truthy(SsVal v) {
  if (ss_is_null(v) || v == SS_FALSE) return 0;
  if (v == SS_TRUE) return 1;
  if (ss_is_num(v)) {
    double d;
    memcpy(&d, &v, sizeof(d));
    return (d != 0.0 && !isnan(d)) ? 1 : 0;
  }
  if (ss_is_str(v)) return ss_as_str(v)->len > 0 ? 1 : 0;
  return 1;
}

/* ===================== Fast Bump Arena ===================== */

#define SS_ARENA_DEFAULT_CAP (64u * 1024u)

static SsArenaSlab* ss_slab_new(size_t cap) {
  SsArenaSlab* s = (SsArenaSlab*)malloc(sizeof(SsArenaSlab) + cap);
  if (!s) abort();
  s->next = NULL;
  s->cap = cap;
  s->used = 0;
  return s;
}

static void* ss_arena_alloc(SsArena* a, size_t size) {
  size = (size + 7u) & ~7u;
  SsArenaSlab* cur = a->cur;
  if (__builtin_expect(cur->used + size > cur->cap, 0)) {
    size_t next_cap = cur->cap * 2u;
    if (next_cap < size) next_cap = size;
    SsArenaSlab* ns = ss_slab_new(next_cap);
    cur->next = ns;
    a->cur = ns;
    cur = ns;
  }
  void* p = cur->data + cur->used;
  cur->used += size;
  return p;
}

void ss_rt_init(SsRtHeader* h, int32_t initial_state_id, int32_t fuel_limit, uint8_t fast_mode) {
  memset(h, 0, sizeof(*h));
  h->state_id = initial_state_id;
  h->fuel_limit = fuel_limit > 0 ? fuel_limit : 1000000;
  h->fuel_remaining = h->fuel_limit;
  h->pending_target_id = -1;
  h->check_invariants = fast_mode ? 0 : 1;
  h->record_journal = fast_mode ? 0 : 1;
  h->lazy_snapshots = fast_mode ? 1 : 0;
  h->output = SS_NULL;
  h->subject = SS_NULL;
  h->pending_args = SS_NULL;
  SsArenaSlab* slab = ss_slab_new(SS_ARENA_DEFAULT_CAP);
  h->arena.head = slab;
  h->arena.cur = slab;
}

static void ss_release(SsVal v);

void ss_rt_reset_step(SsRtHeader* h) {
  if (h->defer_len > 0) {
    for (uint32_t i = 0; i < h->defer_len; i++) ss_release(h->defer_free[i]);
    h->defer_len = 0;
  }
  SsArenaSlab* head = h->arena.head;
  if (__builtin_expect(head->next != NULL, 0)) {
    SsArenaSlab* s = head->next;
    while (s) {
      SsArenaSlab* nxt = s->next;
      free(s);
      s = nxt;
    }
    head->next = NULL;
    h->arena.cur = head;
  }
  head->used = 0;
  h->fuel_remaining = h->fuel_limit;
  h->pending_target_id = -1;
  h->pending_args = SS_NULL;
  h->subject = SS_NULL;
  h->emits.len = 0;
}

void ss_rt_destroy(SsRtHeader* h) {
  if (h->defer_len > 0) {
    for (uint32_t i = 0; i < h->defer_len; i++) ss_release(h->defer_free[i]);
    h->defer_len = 0;
  }
  free(h->defer_free);
  h->defer_free = NULL;
  h->defer_cap = 0;
  if (h->extra) {
    for (uint32_t i = 0; i < h->extra->tx_len; i++) free(h->extra->tx_stack[i].saved_durable);
    free(h->extra->tx_stack);
    free(h->extra->journal);
    free(h->extra->postponed);
    free(h->extra);
    h->extra = NULL;
  }
  SsArenaSlab* s = h->arena.head;
  while (s) {
    SsArenaSlab* nxt = s->next;
    free(s);
    s = nxt;
  }
  free(h->emits.items);
  h->arena.head = NULL;
  h->arena.cur = NULL;
  h->emits.items = NULL;
  h->emits.len = 0;
  h->emits.cap = 0;
}

void ss_trap_fuel(SsRtHeader* h) {
  (void)h;
  fprintf(stderr, "StateScript runtime error: Fuel budget exceeded\n");
  abort();
}

void ss_trap_invariant(SsRtHeader* h, int32_t idx) {
  fprintf(stderr, "StateScript runtime error: Invariant #%d violated in state %d\n", idx + 1, h->state_id);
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
  uint8_t acc = 0;
  for (uint32_t i = 0; i < len; i++) acc |= (uint8_t)p[i];
  return (acc & 0x80u) == 0;
}

static SsStr* ss_str_alloc_arena(SsRtHeader* h, const char* ptr, uint32_t len, uint32_t flags) {
  SsStr* s = (SsStr*)ss_arena_alloc(&h->arena, sizeof(SsStr));
  s->rc = 1;
  s->len = len;
  s->flags = flags | SS_STR_ARENA;
  s->hash = 0;
  s->ptr = ptr;
  return s;
}

static SsStr* ss_str_copy_arena(SsRtHeader* h, const char* ptr, uint32_t len) {
  char* buf = (char*)ss_arena_alloc(&h->arena, (size_t)len + 1u);
  if (len > 0) memcpy(buf, ptr, len);
  buf[len] = '\0';
  return ss_str_alloc_arena(h, buf, len, is_all_ascii(buf, len) ? SS_STR_ASCII : 0u);
}

SsVal ss_str_lit(SsRtHeader* h, const char* ptr, uint32_t len) {
  SsStr* s = ss_str_alloc_arena(h, ptr, len, is_all_ascii(ptr, len) ? SS_STR_ASCII : 0u);
  return ss_tag_ptr(SS_TAG_STR, s);
}

static inline uint32_t ss_str_hash(SsStr* s) {
  if (__builtin_expect(s->hash == 0, 0)) s->hash = fnv1a_32(s->ptr, s->len);
  return s->hash;
}

static inline bool ss_str_eq(SsStr* a, SsStr* b) {
  if (a == b) return true;
  if (a->len != b->len) return false;
  if (a->ptr == b->ptr) return true;
  if (a->hash && b->hash && a->hash != b->hash) return false;
  return a->len == 0 || memcmp(a->ptr, b->ptr, a->len) == 0;
}

static const SsStr SS_EMPTY_STR = { 1, 0, SS_STR_ASCII | SS_STR_STATIC, 2166136261u, "" };
static const SsStr SS_TRUE_STR  = { 1, 4, SS_STR_ASCII | SS_STR_STATIC, 1303515621u, "true" };
static const SsStr SS_FALSE_STR = { 1, 5, SS_STR_ASCII | SS_STR_STATIC, 184981856u,  "false" };
static const SsStr SS_OBJ_STR   = { 1, 8, SS_STR_ASCII | SS_STR_STATIC, 2609197493u, "[object]" };
static const SsStr SS_TY_NULL   = { 1, 4, SS_STR_ASCII | SS_STR_STATIC, 0u, "null" };
static const SsStr SS_TY_BOOL   = { 1, 4, SS_STR_ASCII | SS_STR_STATIC, 0u, "bool" };
static const SsStr SS_TY_NUM    = { 1, 6, SS_STR_ASCII | SS_STR_STATIC, 0u, "number" };
static const SsStr SS_TY_STR    = { 1, 6, SS_STR_ASCII | SS_STR_STATIC, 0u, "string" };
static const SsStr SS_TY_LIST   = { 1, 4, SS_STR_ASCII | SS_STR_STATIC, 0u, "list" };
static const SsStr SS_TY_REC    = { 1, 6, SS_STR_ASCII | SS_STR_STATIC, 0u, "record" };

SsVal ss_type_of(SsVal v) {
  if (ss_is_num(v)) return ss_tag_ptr(SS_TAG_STR, &SS_TY_NUM);
  if (ss_is_str(v)) return ss_tag_ptr(SS_TAG_STR, &SS_TY_STR);
  if (ss_is_rec_v(v) || ss_is_struct_v(v)) return ss_tag_ptr(SS_TAG_STR, &SS_TY_REC);
  if (ss_is_list_v(v) || ss_is_tbuf_v(v)) return ss_tag_ptr(SS_TAG_STR, &SS_TY_LIST);
  if (ss_is_bool(v)) return ss_tag_ptr(SS_TAG_STR, &SS_TY_BOOL);
  return ss_tag_ptr(SS_TAG_STR, &SS_TY_NULL);
}

static SsStr ss_small_int_strs[256];
static char ss_small_int_chars[256][4];
static bool ss_small_int_inited = false;

static void ss_init_small_ints(void) {
  if (__builtin_expect(ss_small_int_inited, 1)) return;
  for (uint32_t i = 0; i < 256u; i++) {
    char* b = ss_small_int_chars[i];
    uint32_t len = 0;
    if (i >= 100u) { b[len++] = (char)('0' + (i / 100u)); b[len++] = (char)('0' + ((i / 10u) % 10u)); b[len++] = (char)('0' + (i % 10u)); }
    else if (i >= 10u) { b[len++] = (char)('0' + (i / 10u)); b[len++] = (char)('0' + (i % 10u)); }
    else { b[len++] = (char)('0' + i); }
    b[len] = '\0';
    ss_small_int_strs[i].rc = 1;
    ss_small_int_strs[i].len = len;
    ss_small_int_strs[i].flags = SS_STR_ASCII | SS_STR_STATIC;
    ss_small_int_strs[i].hash = fnv1a_32(b, len);
    ss_small_int_strs[i].ptr = b;
  }
  ss_small_int_inited = true;
}

static __attribute__((noinline)) SsStr* ss_val_to_sstr_slow(SsRtHeader* h, SsVal v) {
  if (ss_is_null(v)) return (SsStr*)&SS_EMPTY_STR;
  if (v == SS_TRUE) return (SsStr*)&SS_TRUE_STR;
  if (v == SS_FALSE) return (SsStr*)&SS_FALSE_STR;
  if (ss_is_num(v)) {
    double d;
    memcpy(&d, &v, sizeof(d));
    char tmp[64];
    int n;
    if (isfinite(d) && floor(d) == d && fabs(d) < 9007199254740992.0) {
      /* Fast inline int64 -> ASCII with prehashed zero-alloc 0..255 cache! */
      int64_t iv = (int64_t)d;
      if (__builtin_expect((uint64_t)iv < 256u, 1)) {
        if (__builtin_expect(!ss_small_int_inited, 0)) ss_init_small_ints();
        return &ss_small_int_strs[(uint32_t)iv];
      }
      char rev[32];
      int rlen = 0;
      uint64_t uv = iv < 0 ? (uint64_t)(-iv) : (uint64_t)iv;
      do {
        rev[rlen++] = (char)('0' + (uv % 10u));
        uv /= 10u;
      } while (uv != 0);
      n = 0;
      if (iv < 0) tmp[n++] = '-';
      while (rlen > 0) tmp[n++] = rev[--rlen];
    } else {
      n = snprintf(tmp, sizeof(tmp), "%.15g", d);
      if (n < 0) n = 0;
    }
    return ss_str_copy_arena(h, tmp, (uint32_t)n);
  }
  return (SsStr*)&SS_OBJ_STR;
}

static inline SsStr* ss_val_to_sstr(SsRtHeader* h, SsVal v) {
  if (__builtin_expect(ss_is_str(v), 1)) return ss_as_str(v);
  return ss_val_to_sstr_slow(h, v);
}

SsVal ss_to_str(SsRtHeader* h, SsVal v) {
  return ss_tag_ptr(SS_TAG_STR, ss_val_to_sstr(h, v));
}

double ss_to_int(SsVal v) {
  double d = ss_unbox_f64(v);
  if (!isfinite(d)) return 0.0;
  return trunc(d);
}

static inline void ss_freeze_builder(SsVal v) {
  if (ss_is_str(v)) {
    SsStr* s = ss_as_str(v);
    if (__builtin_expect((s->flags & SS_STR_BUILDER) != 0, 0)) s->rc++;
  }
}

SsVal ss_str_concat(SsRtHeader* h, SsVal a, SsVal b) {
  SsStr* sa = ss_val_to_sstr(h, a);
  SsStr* sb = ss_val_to_sstr(h, b);
  if (sa->len == 0) return ss_tag_ptr(SS_TAG_STR, sb);
  if (sb->len == 0) return ss_tag_ptr(SS_TAG_STR, sa);
  uint32_t len = sa->len + sb->len;
  char* buf = (char*)ss_arena_alloc(&h->arena, (size_t)len + 1u);
  memcpy(buf, sa->ptr, sa->len);
  memcpy(buf + sa->len, sb->ptr, sb->len);
  buf[len] = '\0';
  uint32_t flags = (sa->flags & sb->flags & SS_STR_ASCII);
  return ss_tag_ptr(SS_TAG_STR, ss_str_alloc_arena(h, buf, len, flags));
}

SsVal ss_str_append_local(SsRtHeader* h, SsVal a, SsVal b) {
  if (__builtin_expect(ss_is_num(a) && ss_is_num(b), 0)) {
    return ss_box_f64(ss_unbox_f64(a) + ss_unbox_f64(b));
  }
  if (__builtin_expect(ss_is_list_v(a) && ss_is_list_v(b), 0)) {
    SsVal out = ss_list_new(h);
    ss_list_extend(h, out, a);
    ss_list_extend(h, out, b);
    return out;
  }
  SsStr* sa = ss_val_to_sstr(h, a);
  SsStr* sb = ss_val_to_sstr(h, b);
  if (sb->len == 0) return ss_tag_ptr(SS_TAG_STR, sa);
  if (__builtin_expect((sa->flags & SS_STR_BUILDER) != 0 && sa->rc == 1, 1)) {
    SsStrBuilder* bld = (SsStrBuilder*)sa;
    uint32_t need = sa->len + sb->len + 1u;
    if (__builtin_expect(need > bld->cap, 0)) {
      uint32_t ncap = bld->cap * 2u;
      while (ncap < need) ncap *= 2u;
      char* nbuf = (char*)ss_arena_alloc(&h->arena, ncap);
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
    if (!(sb->flags & SS_STR_ASCII)) sa->flags &= ~SS_STR_ASCII;
    return ss_tag_ptr(SS_TAG_STR, sa);
  }
  uint32_t len = sa->len + sb->len;
  uint32_t cap = 64u;
  while (cap < len + 16u) cap *= 2u;
  SsStrBuilder* bld = (SsStrBuilder*)ss_arena_alloc(&h->arena, sizeof(SsStrBuilder));
  char* buf = (char*)ss_arena_alloc(&h->arena, cap);
  if (sa->len > 0) memcpy(buf, sa->ptr, sa->len);
  memcpy(buf + sa->len, sb->ptr, sb->len);
  buf[len] = '\0';
  bld->base.rc = 1;
  bld->base.len = len;
  bld->base.flags = (sa->flags & sb->flags & SS_STR_ASCII) | SS_STR_ARENA | SS_STR_BUILDER;
  bld->base.hash = 0;
  bld->base.ptr = buf;
  bld->cap = cap;
  bld->_pad = 0;
  return ss_tag_ptr(SS_TAG_STR, &bld->base);
}

int32_t ss_str_index_of_byte(SsRtHeader* h, SsVal sv, int32_t ch, int32_t from) {
  SsStr* s = ss_val_to_sstr(h, sv);
  if (from < 0) from = 0;
  if ((uint32_t)from >= s->len) return -1;
  const char* hit = (const char*)memchr(s->ptr + from, ch & 0xff, (size_t)(s->len - (uint32_t)from));
  return hit ? (int32_t)(hit - s->ptr) : -1;
}

int32_t ss_str_index_of(SsRtHeader* h, SsVal sv, SsVal sub_v, int32_t from) {
  if (ss_is_tbuf_v(sv)) return ss_bytes_find(h, sv, (int32_t)ss_unbox_f64(sub_v), from);
  SsStr* s = ss_val_to_sstr(h, sv);
  SsStr* sub = ss_val_to_sstr(h, sub_v);
  if (from < 0) from = 0;
  if (sub->len == 0) return (uint32_t)from <= s->len ? from : (int32_t)s->len;
  if ((uint32_t)from + sub->len > s->len) return -1;

  const char* base = s->ptr;
  const char* p = base + from;
  const char* end = base + s->len - sub->len + 1;
  uint8_t first = (uint8_t)sub->ptr[0];

  if (sub->len == 1) {
    const char* hit = (const char*)memchr(p, first, (size_t)(s->len - (uint32_t)from));
    return hit ? (int32_t)(hit - base) : -1;
  }

  while (p < end) {
    const char* hit = (const char*)memchr(p, first, (size_t)(end - p));
    if (!hit) return -1;
    if (memcmp(hit + 1, sub->ptr + 1, sub->len - 1) == 0) {
      return (int32_t)(hit - base);
    }
    p = hit + 1;
  }
  return -1;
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

SsVal ss_str_slice2(SsRtHeader* h, SsVal v, int32_t start) {
  if (ss_is_list_v(v)) return ss_list_slice(h, v, start);
  if (ss_is_tbuf_v(v)) return ss_tbuf_slice(h, v, start, (int32_t)ss_as_tbuf(v)->len);
  SsStr* s = ss_val_to_sstr(h, v);
  int32_t end = (int32_t)s->len;
  clamp_slice((int32_t)s->len, &start, &end);
  if (__builtin_expect((s->flags & SS_STR_BUILDER) != 0, 0)) s->rc++;
  return ss_tag_ptr(SS_TAG_STR, ss_str_alloc_arena(h, s->ptr + start, (uint32_t)(end - start), s->flags & SS_STR_ASCII));
}

SsVal ss_str_slice3(SsRtHeader* h, SsVal v, int32_t start, int32_t end) {
  if (ss_is_list_v(v)) {
    SsList* l = ss_as_list(v);
    clamp_slice((int32_t)l->len, &start, &end);
    SsVal out = ss_list_new(h);
    for (int32_t i = start; i < end; i++) ss_list_push(h, out, l->items[i]);
    return out;
  }
  if (ss_is_tbuf_v(v)) return ss_tbuf_slice(h, v, start, end);
  SsStr* s = ss_val_to_sstr(h, v);
  clamp_slice((int32_t)s->len, &start, &end);
  if (__builtin_expect((s->flags & SS_STR_BUILDER) != 0, 0)) s->rc++;
  /* Zero-copy slice: 0 malloc, 0 memcpy! */
  return ss_tag_ptr(SS_TAG_STR, ss_str_alloc_arena(h, s->ptr + start, (uint32_t)(end - start), s->flags & SS_STR_ASCII));
}

int32_t ss_str_starts_byte(SsRtHeader* h, SsVal sv, int32_t ch) {
  SsStr* s = ss_val_to_sstr(h, sv);
  return (s->len > 0 && (uint8_t)s->ptr[0] == (uint8_t)ch) ? 1 : 0;
}

int32_t ss_str_starts(SsRtHeader* h, SsVal sv, SsVal pref_v) {
  if (ss_is_tbuf_v(sv)) return ss_bytes_starts(h, sv, pref_v);
  SsStr* s = ss_val_to_sstr(h, sv);
  SsStr* p = ss_val_to_sstr(h, pref_v);
  if (p->len > s->len) return 0;
  return (p->len == 0 || memcmp(s->ptr, p->ptr, p->len) == 0) ? 1 : 0;
}

int32_t ss_str_ends_byte(SsRtHeader* h, SsVal sv, int32_t ch) {
  SsStr* s = ss_val_to_sstr(h, sv);
  return (s->len > 0 && (uint8_t)s->ptr[s->len - 1u] == (uint8_t)ch) ? 1 : 0;
}

int32_t ss_str_ends(SsRtHeader* h, SsVal sv, SsVal suf_v) {
  if (ss_is_tbuf_v(sv)) return ss_bytes_ends(h, sv, suf_v);
  SsStr* s = ss_val_to_sstr(h, sv);
  SsStr* sf = ss_val_to_sstr(h, suf_v);
  if (sf->len > s->len) return 0;
  return (sf->len == 0 || memcmp(s->ptr + (s->len - sf->len), sf->ptr, sf->len) == 0) ? 1 : 0;
}

int32_t ss_str_single_byte(SsVal sv) {
  if (__builtin_expect(ss_is_str(sv), 1)) {
    SsStr* s = ss_as_str(sv);
    if (__builtin_expect(s->len == 1, 1)) return (uint8_t)s->ptr[0];
  }
  return -1;
}

int32_t ss_str_char_code(SsRtHeader* h, SsVal sv, int32_t idx) {
  SsStr* s = ss_val_to_sstr(h, sv);
  if (idx < 0 || (uint32_t)idx >= s->len) return -1;
  if (__builtin_expect((s->flags & SS_STR_ASCII) != 0, 1)) {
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
  return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f' || c == '\v';
}

SsVal ss_str_trim(SsRtHeader* h, SsVal sv) {
  SsStr* s = ss_val_to_sstr(h, sv);
  uint32_t start = 0;
  uint32_t end = s->len;
  while (start < end && is_ws((uint8_t)s->ptr[start])) start++;
  while (end > start && is_ws((uint8_t)s->ptr[end - 1])) end--;
  if (start == 0 && end == s->len) return ss_tag_ptr(SS_TAG_STR, s);
  if (__builtin_expect((s->flags & SS_STR_BUILDER) != 0, 0)) s->rc++;
  return ss_tag_ptr(SS_TAG_STR, ss_str_alloc_arena(h, s->ptr + start, end - start, s->flags & SS_STR_ASCII));
}

SsVal ss_str_split(SsRtHeader* h, SsVal sv, SsVal sep_v) {
  SsStr* s = ss_val_to_sstr(h, sv);
  SsStr* sep = ss_val_to_sstr(h, sep_v);
  SsVal out = ss_list_new(h);
  uint32_t ascii_flag = s->flags & SS_STR_ASCII;
  if (__builtin_expect((s->flags & SS_STR_BUILDER) != 0, 0)) s->rc++;
  if (sep->len == 0) {
    for (uint32_t i = 0; i < s->len; i++) {
      ss_list_push(h, out, ss_tag_ptr(SS_TAG_STR, ss_str_alloc_arena(h, s->ptr + i, 1, ascii_flag)));
    }
    return out;
  }
  if (__builtin_expect(sep->len == 1, 1)) {
    unsigned char ch = (unsigned char)sep->ptr[0];
    const char* base = s->ptr;
    const char* end = base + s->len;
    const char* hit = (const char*)memchr(base, ch, s->len);
    if (!hit) {
      ss_list_push(h, out, ss_tag_ptr(SS_TAG_STR, s));
      return out;
    }
    const char* p = base;
    while (hit) {
      ss_list_push(h, out, ss_tag_ptr(SS_TAG_STR, ss_str_alloc_arena(h, p, (uint32_t)(hit - p), ascii_flag)));
      p = hit + 1;
      hit = (p < end) ? (const char*)memchr(p, ch, (size_t)(end - p)) : NULL;
    }
    ss_list_push(h, out, ss_tag_ptr(SS_TAG_STR, ss_str_alloc_arena(h, p, (uint32_t)(end - p), ascii_flag)));
    return out;
  }
  uint32_t pos = 0;
  while (pos <= s->len) {
    int32_t hit = ss_str_index_of(h, sv, sep_v, (int32_t)pos);
    if (hit < 0) {
      ss_list_push(h, out, ss_tag_ptr(SS_TAG_STR, ss_str_alloc_arena(h, s->ptr + pos, s->len - pos, ascii_flag)));
      break;
    }
    ss_list_push(h, out, ss_tag_ptr(SS_TAG_STR, ss_str_alloc_arena(h, s->ptr + pos, (uint32_t)hit - pos, ascii_flag)));
    pos = (uint32_t)hit + sep->len;
  }
  return out;
}

SsVal ss_str_lower(SsRtHeader* h, SsVal sv) {
  SsStr* s = ss_val_to_sstr(h, sv);
  uint32_t n = s->len;
  const char* p = s->ptr;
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
#endif
  if (first == n) {
    for (; i < n; i++) {
      if ((unsigned)((uint8_t)p[i] - 'A') < 26u) { first = i; break; }
    }
  }
  if (first == n) return ss_tag_ptr(SS_TAG_STR, s);
  char* buf = (char*)ss_arena_alloc(&h->arena, (size_t)n + 1u);
  if (first > 0) memcpy(buf, p, first);
  uint32_t j = first;
#if defined(__wasm_simd128__)
  for (; j + 16 <= n; j += 16) {
    v128_t ch = wasm_v128_load(p + j);
    v128_t is_up = wasm_u8x16_lt(wasm_i8x16_sub(ch, vA), v26);
    wasm_v128_store(buf + j, wasm_v128_or(ch, wasm_v128_and(is_up, v20)));
  }
#endif
  for (; j < n; j++) {
    uint8_t c = (uint8_t)p[j];
    buf[j] = ((unsigned)(c - 'A') < 26u) ? (char)(c | 0x20u) : (char)c;
  }
  buf[n] = '\0';
  return ss_tag_ptr(SS_TAG_STR, ss_str_alloc_arena(h, buf, n, s->flags & SS_STR_ASCII));
}

SsVal ss_str_upper(SsRtHeader* h, SsVal sv) {
  SsStr* s = ss_val_to_sstr(h, sv);
  uint32_t n = s->len;
  const char* p = s->ptr;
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
#endif
  if (first == n) {
    for (; i < n; i++) {
      if ((unsigned)((uint8_t)p[i] - 'a') < 26u) { first = i; break; }
    }
  }
  if (first == n) return ss_tag_ptr(SS_TAG_STR, s);
  char* buf = (char*)ss_arena_alloc(&h->arena, (size_t)n + 1u);
  if (first > 0) memcpy(buf, p, first);
  uint32_t j = first;
#if defined(__wasm_simd128__)
  for (; j + 16 <= n; j += 16) {
    v128_t ch = wasm_v128_load(p + j);
    v128_t is_lo = wasm_u8x16_lt(wasm_i8x16_sub(ch, va), v26);
    wasm_v128_store(buf + j, wasm_v128_xor(ch, wasm_v128_and(is_lo, v20)));
  }
#endif
  for (; j < n; j++) {
    uint8_t c = (uint8_t)p[j];
    buf[j] = ((unsigned)(c - 'a') < 26u) ? (char)(c - 32u) : (char)c;
  }
  buf[n] = '\0';
  return ss_tag_ptr(SS_TAG_STR, ss_str_alloc_arena(h, buf, n, s->flags & SS_STR_ASCII));
}

SsVal ss_str_replace(SsRtHeader* h, SsVal sv, SsVal from_v, SsVal to_v) {
  SsStr* s = ss_val_to_sstr(h, sv);
  SsStr* from = ss_val_to_sstr(h, from_v);
  SsStr* to = ss_val_to_sstr(h, to_v);
  if (from->len == 0 || s->len < from->len) return ss_tag_ptr(SS_TAG_STR, s);

  /* Fast SIMD memchr path for 1-byte needles (zero-copy when not found!) */
  if (from->len == 1) {
    unsigned char ch = (unsigned char)from->ptr[0];
    const char* first = (const char*)memchr(s->ptr, ch, s->len);
    if (!first) return ss_tag_ptr(SS_TAG_STR, s);
    uint32_t count = 1;
    const char* p = first + 1;
    const char* end = s->ptr + s->len;
    while (p < end) {
      const char* next = (const char*)memchr(p, ch, (size_t)(end - p));
      if (!next) break;
      count++;
      p = next + 1;
    }
    uint32_t out_len = s->len - count + count * to->len;
    char* buf = (char*)ss_arena_alloc(&h->arena, (size_t)out_len + 1u);
    char* dst = buf;
    const char* cur = s->ptr;
    const char* hit = first;
    while (hit) {
      size_t chunk = (size_t)(hit - cur);
      if (chunk > 0) { memcpy(dst, cur, chunk); dst += chunk; }
      if (to->len > 0) { memcpy(dst, to->ptr, to->len); dst += to->len; }
      cur = hit + 1;
      hit = cur < end ? (const char*)memchr(cur, ch, (size_t)(end - cur)) : NULL;
    }
    size_t rem = (size_t)(end - cur);
    if (rem > 0) { memcpy(dst, cur, rem); dst += rem; }
    *dst = '\0';
    uint32_t flags = (s->flags & to->flags & SS_STR_ASCII);
    return ss_tag_ptr(SS_TAG_STR, ss_str_alloc_arena(h, buf, out_len, flags));
  }

  /* Multi-byte needle: fast zero-copy bailout if first search misses */
  int32_t first_hit = ss_str_index_of(h, sv, from_v, 0);
  if (first_hit < 0) return ss_tag_ptr(SS_TAG_STR, s);
  uint32_t count = 1;
  uint32_t pos = (uint32_t)first_hit + from->len;
  while (pos + from->len <= s->len) {
    int32_t hit = ss_str_index_of(h, sv, from_v, (int32_t)pos);
    if (hit < 0) break;
    count++;
    pos = (uint32_t)hit + from->len;
  }
  uint32_t out_len = s->len - count * from->len + count * to->len;
  char* buf = (char*)ss_arena_alloc(&h->arena, (size_t)out_len + 1u);
  char* dst = buf;
  pos = 0;
  int32_t hit = first_hit;
  while (hit >= 0) {
    uint32_t chunk = (uint32_t)hit - pos;
    if (chunk > 0) memcpy(dst, s->ptr + pos, chunk);
    dst += chunk;
    if (to->len > 0) memcpy(dst, to->ptr, to->len);
    dst += to->len;
    pos = (uint32_t)hit + from->len;
    hit = pos + from->len <= s->len ? ss_str_index_of(h, sv, from_v, (int32_t)pos) : -1;
  }
  uint32_t rem = s->len - pos;
  if (rem > 0) { memcpy(dst, s->ptr + pos, rem); dst += rem; }
  *dst = '\0';
  return ss_tag_ptr(SS_TAG_STR, ss_str_alloc_arena(h, buf, out_len, is_all_ascii(buf, out_len) ? SS_STR_ASCII : 0u));
}

SsVal ss_str_before(SsRtHeader* h, SsVal sv, SsVal dv) {
  int32_t idx = ss_str_index_of(h, sv, dv, 0);
  if (idx < 0) return ss_to_str(h, sv);
  return ss_str_slice3(h, sv, 0, idx);
}

SsVal ss_str_after(SsRtHeader* h, SsVal sv, SsVal dv) {
  int32_t idx = ss_str_index_of(h, sv, dv, 0);
  if (idx < 0) return ss_str_lit(h, "", 0);
  SsStr* d = ss_val_to_sstr(h, dv);
  return ss_str_slice2(h, sv, idx + (int32_t)d->len);
}

static inline int hex_val(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

SsVal ss_str_uri_encode(SsRtHeader* h, SsVal sv) {
  static const char HEX[] = "0123456789ABCDEF";
  SsStr* s = ss_val_to_sstr(h, sv);
  char* buf = (char*)ss_arena_alloc(&h->arena, (size_t)s->len * 3u + 1u);
  uint32_t out = 0;
  for (uint32_t i = 0; i < s->len; i++) {
    uint8_t c = (uint8_t)s->ptr[i];
    if (isalnum(c) || c == '-' || c == '_' || c == '.' || c == '!' || c == '~' || c == '*' || c == '\'' || c == '(' || c == ')') {
      buf[out++] = (char)c;
    } else {
      buf[out++] = '%';
      buf[out++] = HEX[c >> 4];
      buf[out++] = HEX[c & 0x0fu];
    }
  }
  buf[out] = '\0';
  return ss_tag_ptr(SS_TAG_STR, ss_str_alloc_arena(h, buf, out, SS_STR_ASCII));
}

SsVal ss_str_uri_decode(SsRtHeader* h, SsVal sv) {
  SsStr* s = ss_val_to_sstr(h, sv);
  if (!memchr(s->ptr, '%', s->len)) return ss_tag_ptr(SS_TAG_STR, s);
  char* buf = (char*)ss_arena_alloc(&h->arena, (size_t)s->len + 1u);
  uint32_t out = 0;
  for (uint32_t i = 0; i < s->len; i++) {
    if (s->ptr[i] == '%' && i + 2 < s->len) {
      int hi = hex_val(s->ptr[i + 1]);
      int lo = hex_val(s->ptr[i + 2]);
      if (hi >= 0 && lo >= 0) {
        buf[out++] = (char)((hi << 4) | lo);
        i += 2;
        continue;
      }
      return ss_tag_ptr(SS_TAG_STR, s); /* invalid escape -> return original */
    }
    buf[out++] = s->ptr[i];
  }
  buf[out] = '\0';
  return ss_tag_ptr(SS_TAG_STR, ss_str_alloc_arena(h, buf, out, is_all_ascii(buf, out) ? SS_STR_ASCII : 0u));
}

int32_t ss_str_is_int(SsRtHeader* h, SsVal sv) {
  SsStr* s = ss_val_to_sstr(h, sv);
  if (s->len == 0) return 0;
  uint32_t i = (s->ptr[0] == '-') ? 1u : 0u;
  if (i == s->len) return 0;
  for (; i < s->len; i++) {
    if (s->ptr[i] < '0' || s->ptr[i] > '9') return 0;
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
} SsRegexCacheEntry;

static SsRegexCacheEntry ss_re_cache[16];
static uint32_t ss_re_next = 0;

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

int32_t ss_str_matches(SsRtHeader* h, SsVal sv, SsVal pat_v) {
  SsStr* s = ss_val_to_sstr(h, sv);
  SsStr* p = ss_val_to_sstr(h, pat_v);
  SsRegexCacheEntry* ent = NULL;
  for (int i = 0; i < 16; i++) {
    if (ss_re_cache[i].valid && ss_re_cache[i].len == p->len &&
        (p->len == 0 || memcmp(ss_re_cache[i].pat, p->ptr, p->len) == 0)) {
      ent = &ss_re_cache[i];
      break;
    }
  }
  if (ent && ent->is_charclass) {
    if (ent->require_nonempty && s->len == 0) return 0;
    const uint64_t* bm = ent->bitmap;
    for (uint32_t i = 0; i < s->len; i++) {
      uint8_t c = (uint8_t)s->ptr[i];
      if ((bm[c >> 6] & (1ULL << (c & 63u))) == 0) return 0;
    }
    return 1;
  }
  regex_t* re = ent ? &ent->re : NULL;
  regex_t tmp_re;
  bool use_tmp = false;
  if (!re) {
    uint64_t bm[4];
    bool req_ne = false;
    if (p->len < sizeof(ss_re_cache[0].pat) && try_compile_charclass(p->ptr, p->len, bm, &req_ne)) {
      uint32_t slot = ss_re_next++ & 15u;
      if (ss_re_cache[slot].valid && !ss_re_cache[slot].is_charclass) regfree(&ss_re_cache[slot].re);
      memcpy(ss_re_cache[slot].pat, p->ptr, p->len);
      ss_re_cache[slot].len = p->len;
      ss_re_cache[slot].valid = true;
      ss_re_cache[slot].is_charclass = true;
      ss_re_cache[slot].require_nonempty = req_ne;
      memcpy(ss_re_cache[slot].bitmap, bm, sizeof(bm));
      if (req_ne && s->len == 0) return 0;
      for (uint32_t i = 0; i < s->len; i++) {
        uint8_t c = (uint8_t)s->ptr[i];
        if ((bm[c >> 6] & (1ULL << (c & 63u))) == 0) return 0;
      }
      return 1;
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
    if (p->len < sizeof(ss_re_cache[0].pat)) {
      uint32_t slot = ss_re_next++ & 15u;
      if (ss_re_cache[slot].valid && !ss_re_cache[slot].is_charclass) regfree(&ss_re_cache[slot].re);
      ss_re_cache[slot].valid = false;
      ss_re_cache[slot].is_charclass = false;
      if (regcomp(&ss_re_cache[slot].re, cpat, REG_EXTENDED | REG_NOSUB) != 0) return 0;
      memcpy(ss_re_cache[slot].pat, p->ptr, p->len);
      ss_re_cache[slot].len = p->len;
      ss_re_cache[slot].valid = true;
      re = &ss_re_cache[slot].re;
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
    cstr = (char*)ss_arena_alloc(&h->arena, (size_t)s->len + 1u);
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
} SsStrBuf;

static void sb_append(SsStrBuf* sb, const char* data, size_t n) {
  if (__builtin_expect(sb->len + n + 1 > sb->cap, 0)) {
    size_t ncap = sb->cap ? sb->cap * 2 : 256;
    while (ncap < sb->len + n + 1) ncap *= 2;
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
  if (n > 0) memcpy(sb->buf + sb->len, data, n);
  sb->len += n;
  sb->buf[sb->len] = '\0';
}

static void sb_append_json(SsStrBuf* sb, SsVal v) {
  if (ss_is_null(v)) {
    sb_append(sb, "null", 4);
  } else if (v == SS_TRUE) {
    sb_append(sb, "true", 4);
  } else if (v == SS_FALSE) {
    sb_append(sb, "false", 5);
  } else if (ss_is_num(v)) {
    double d;
    memcpy(&d, &v, sizeof(d));
    char tmp[64];
    int n = (isfinite(d) && floor(d) == d && fabs(d) < 9007199254740992.0)
                ? snprintf(tmp, sizeof(tmp), "%.0f", d)
                : snprintf(tmp, sizeof(tmp), "%.15g", d);
    if (n > 0) sb_append(sb, tmp, (size_t)n);
  } else if (ss_is_str(v)) {
    SsStr* s = ss_as_str(v);
    sb_append(sb, "\"", 1);
    for (uint32_t i = 0; i < s->len; i++) {
      char c = s->ptr[i];
      if (c == '"') sb_append(sb, "\\\"", 2);
      else if (c == '\\') sb_append(sb, "\\\\", 2);
      else if (c == '\n') sb_append(sb, "\\n", 2);
      else if (c == '\r') sb_append(sb, "\\r", 2);
      else if (c == '\t') sb_append(sb, "\\t", 2);
      else sb_append(sb, &c, 1);
    }
    sb_append(sb, "\"", 1);
  } else if (ss_is_list_v(v)) {
    SsList* l = ss_as_list(v);
    sb_append(sb, "[", 1);
    for (uint32_t i = 0; i < l->len; i++) {
      if (i > 0) sb_append(sb, ",", 1);
      sb_append_json(sb, l->items[i]);
    }
    sb_append(sb, "]", 1);
  } else if (ss_is_rec_v(v)) {
    SsRec* r = ss_as_rec(v);
    if (r->flags & SS_REC_MAP) {
      extern void ss_map_append_json_fwd(SsStrBuf* sb, SsVal v);
      ss_map_append_json_fwd(sb, v);
      return;
    }
    sb_append(sb, "{", 1);
    bool first = true;
    for (uint32_t i = 0; i < r->cap; i++) {
      if (r->entries[i].state == 1) {
        if (!first) sb_append(sb, ",", 1);
        first = false;
        sb_append_json(sb, ss_tag_ptr(SS_TAG_STR, r->entries[i].key));
        sb_append(sb, ":", 1);
        sb_append_json(sb, r->entries[i].val);
      }
    }
    sb_append(sb, "}", 1);
  } else if (ss_is_struct_v(v)) {
    SsStruct* st = ss_as_struct(v);
    const SsStructDesc* d = st->desc;
    sb_append(sb, "{", 1);
    for (uint32_t i = 0; i < d->nfields; i++) {
      if (i > 0) sb_append(sb, ",", 1);
      sb_append_json(sb, ss_tag_ptr(SS_TAG_STR, d->field_names[i]));
      sb_append(sb, ":", 1);
      sb_append_json(sb, st->fields[i]);
    }
    sb_append(sb, "}", 1);
  } else if (ss_is_tbuf_v(v)) {
    SsTypedBuf* tb = ss_as_tbuf(v);
    if (tb->flags & SS_TBUF_BITSET) {
      sb_append(sb, "[", 1);
      uint32_t nw = (tb->len + 63u) >> 6;
      const uint64_t* w = (const uint64_t*)tb->data;
      bool first = true;
      for (uint32_t i = 0; i < nw; i++) {
        uint64_t word = w[i];
        while (word != 0) {
          int bit = __builtin_ctzll(word);
          uint32_t idx = (i << 6) + (uint32_t)bit;
          if (idx < tb->len) {
            if (!first) sb_append(sb, ",", 1);
            first = false;
            char tmp[24]; int k = snprintf(tmp, sizeof(tmp), "%u", idx);
            if (k > 0) sb_append(sb, tmp, (size_t)k);
          }
          word &= word - 1ULL;
        }
      }
      sb_append(sb, "]", 1);
      return;
    }
    sb_append(sb, "[", 1);
    for (uint32_t i = 0; i < tb->len; i++) {
      if (i > 0) sb_append(sb, ",", 1);
      sb_append_json(sb, ss_tbuf_get_i32(NULL, v, (int32_t)i));
    }
    sb_append(sb, "]", 1);
  }
}

SsVal ss_json_encode(SsRtHeader* h, SsVal v) {
  char stack[256];
  SsStrBuf sb = { stack, 0, sizeof(stack), false };
  sb_append_json(&sb, v);
  SsStr* out = ss_str_copy_arena(h, sb.buf, (uint32_t)sb.len);
  if (sb.on_heap) free(sb.buf);
  return ss_tag_ptr(SS_TAG_STR, out);
}

/* ===================== Lists ===================== */

SsVal ss_list_new(SsRtHeader* h) {
  SsList* l = (SsList*)ss_arena_alloc(&h->arena, sizeof(SsList));
  l->rc = 1;
  l->len = 0;
  l->cap = 8;
  l->flags = SS_STR_ARENA;
  l->items = (SsVal*)ss_arena_alloc(&h->arena, sizeof(SsVal) * l->cap);
  return ss_tag_ptr(SS_TAG_LIST, l);
}

SsVal ss_list_push(SsRtHeader* h, SsVal lv, SsVal item) {
  SsList* l = ss_as_list(lv);
  if (__builtin_expect(l->len >= l->cap, 0)) {
    uint32_t ncap = l->cap ? l->cap * 2u : 8u;
    SsVal* nitems = (l->flags & SS_STR_ARENA)
                        ? (SsVal*)ss_arena_alloc(&h->arena, sizeof(SsVal) * ncap)
                        : (SsVal*)malloc(sizeof(SsVal) * ncap);
    if (l->len > 0) memcpy(nitems, l->items, sizeof(SsVal) * l->len);
    if (!(l->flags & SS_STR_ARENA)) free(l->items);
    l->items = nitems;
    l->cap = ncap;
  }
  SsVal stored = (l->flags & SS_STR_ARENA) ? item : ss_promote(h, item);
  l->items[l->len++] = stored;
  if (ss_is_list_v(stored) && (ss_as_list(stored)->flags & SS_STR_ARENA)) ss_as_list(stored)->rc++;
  else if (ss_is_rec_v(stored) && (ss_as_rec(stored)->flags & SS_STR_ARENA)) ss_as_rec(stored)->rc++;
  else ss_freeze_builder(stored);
  return lv;
}

SsVal ss_list_append_local(SsRtHeader* h, SsVal lv, SsVal item) {
  if (__builtin_expect(ss_is_list_v(lv), 1)) {
    SsList* l = ss_as_list(lv);
    if (__builtin_expect(l->rc == 1 && (l->flags & SS_STR_ARENA), 1)) {
      return ss_list_push(h, lv, item);
    }
    SsVal nl = ss_list_new(h);
    SsList* dl = ss_as_list(nl);
    uint32_t need = l->len + 1u;
    if (need > dl->cap) {
      uint32_t ncap = 8u;
      while (ncap < need) ncap *= 2u;
      dl->items = (SsVal*)ss_arena_alloc(&h->arena, sizeof(SsVal) * ncap);
      dl->cap = ncap;
    }
    if (l->len > 0) memcpy(dl->items, l->items, sizeof(SsVal) * l->len);
    dl->len = l->len;
    return ss_list_push(h, nl, item);
  }
  SsVal nl = ss_list_new(h);
  return ss_list_push(h, nl, item);
}

SsVal ss_list_extend(SsRtHeader* h, SsVal lv, SsVal src) {
  if (!ss_is_list_v(src)) return lv;
  SsList* s = ss_as_list(src);
  for (uint32_t i = 0; i < s->len; i++) ss_list_push(h, lv, s->items[i]);
  return lv;
}

SsVal ss_list_slice(SsRtHeader* h, SsVal lv, int32_t start) {
  if (!ss_is_list_v(lv)) return ss_list_new(h);
  SsList* l = ss_as_list(lv);
  int32_t end = (int32_t)l->len;
  clamp_slice((int32_t)l->len, &start, &end);
  SsVal out = ss_list_new(h);
  for (int32_t i = start; i < end; i++) ss_list_push(h, out, l->items[i]);
  return out;
}

int32_t ss_is_list(SsVal v) {
  return (ss_is_list_v(v) || ss_is_tbuf_v(v)) ? 1 : 0;
}

int32_t ss_iter_len(SsVal v) {
  if (ss_is_list_v(v)) return (int32_t)ss_as_list(v)->len;
  if (ss_is_tbuf_v(v)) return (int32_t)ss_as_tbuf(v)->len;
  return 0;
}

SsVal ss_iter_get(SsVal v, int32_t idx) {
  if (ss_is_tbuf_v(v)) return ss_tbuf_get_i32(NULL, v, idx);
  if (!ss_is_list_v(v)) return SS_NULL;
  SsList* l = ss_as_list(v);
  if (idx < 0 || (uint32_t)idx >= l->len) return SS_NULL;
  return l->items[idx];
}

SsVal ss_list_join(SsRtHeader* h, SsVal lv, SsVal sep_v) {
  if (!ss_is_list_v(lv)) return ss_to_str(h, lv);
  SsList* l = ss_as_list(lv);
  if (l->len == 0) return ss_str_lit(h, "", 0);
  SsStr* sep = ss_val_to_sstr(h, sep_v);
  SsStr** parts = (SsStr**)ss_arena_alloc(&h->arena, sizeof(SsStr*) * l->len);
  uint32_t total = sep->len * (l->len - 1u);
  for (uint32_t i = 0; i < l->len; i++) {
    parts[i] = ss_val_to_sstr(h, l->items[i]);
    total += parts[i]->len;
  }
  char* buf = (char*)ss_arena_alloc(&h->arena, (size_t)total + 1u);
  char* dst = buf;
  for (uint32_t i = 0; i < l->len; i++) {
    if (i > 0 && sep->len > 0) {
      memcpy(dst, sep->ptr, sep->len);
      dst += sep->len;
    }
    if (parts[i]->len > 0) {
      memcpy(dst, parts[i]->ptr, parts[i]->len);
      dst += parts[i]->len;
    }
  }
  *dst = '\0';
  return ss_tag_ptr(SS_TAG_STR, ss_str_alloc_arena(h, buf, total, is_all_ascii(buf, total) ? SS_STR_ASCII : 0u));
}

SsVal ss_list_reverse(SsRtHeader* h, SsVal v) {
  if (ss_is_list_v(v)) {
    SsList* l = ss_as_list(v);
    SsVal out = ss_list_new(h);
    for (int32_t i = (int32_t)l->len - 1; i >= 0; i--) ss_list_push(h, out, l->items[i]);
    return out;
  }
  SsStr* s = ss_val_to_sstr(h, v);
  char* buf = (char*)ss_arena_alloc(&h->arena, (size_t)s->len + 1u);
  for (uint32_t i = 0; i < s->len; i++) buf[i] = s->ptr[s->len - 1u - i];
  buf[s->len] = '\0';
  return ss_tag_ptr(SS_TAG_STR, ss_str_alloc_arena(h, buf, s->len, s->flags & SS_STR_ASCII));
}

/* ===================== Open-Addressed CoW Records ===================== */

static bool is_proto_key(const char* k, uint32_t len) {
  return (len == 9 && memcmp(k, "__proto__", 9) == 0) ||
         (len == 11 && memcmp(k, "constructor", 11) == 0) ||
         (len == 9 && memcmp(k, "prototype", 9) == 0);
}

static SsRec* ss_rec_alloc_arena(SsRtHeader* h, uint32_t cap) {
  SsRec* r = (SsRec*)ss_arena_alloc(&h->arena, sizeof(SsRec));
  r->rc = 1;
  r->len = 0;
  r->used = 0;
  r->cap = cap;
  r->flags = SS_STR_ARENA;
  r->entries = (SsRecEntry*)ss_arena_alloc(&h->arena, sizeof(SsRecEntry) * cap);
  memset(r->entries, 0, sizeof(SsRecEntry) * cap);
  return r;
}

static void ss_rec_rehash(SsRtHeader* h, SsRec* r, uint32_t ncap) {
  SsRecEntry* nent = (r->flags & SS_STR_ARENA)
                         ? (SsRecEntry*)ss_arena_alloc(&h->arena, sizeof(SsRecEntry) * ncap)
                         : (SsRecEntry*)calloc(ncap, sizeof(SsRecEntry));
  if (r->flags & SS_STR_ARENA) memset(nent, 0, sizeof(SsRecEntry) * ncap);
  uint32_t mask = ncap - 1u;
  uint32_t limit = (r->flags & SS_REC_FLAT) ? r->len : r->cap;
  for (uint32_t i = 0; i < limit; i++) {
    if (r->entries[i].state == 1) {
      uint32_t kh = ss_str_hash(r->entries[i].key);
      r->entries[i].hash = kh;
      uint32_t slot = kh & mask;
      while (nent[slot].state == 1) slot = (slot + 1u) & mask;
      nent[slot] = r->entries[i];
    }
  }
  if (!(r->flags & (SS_STR_ARENA | SS_REC_INLINE))) free(r->entries);
  r->entries = nent;
  r->cap = ncap;
  r->used = r->len;
  r->flags &= ~(SS_REC_FLAT | SS_REC_INLINE);
}

static void ss_rec_put_inplace(SsRtHeader* h, SsRec* r, SsStr* key, SsVal val) {
  if (__builtin_expect((key->flags & SS_STR_BUILDER) != 0, 0)) key->rc++;
  ss_freeze_builder(val);
  if (__builtin_expect((r->flags & SS_REC_FLAT) != 0, 0)) {
    ss_rec_rehash(h, r, r->cap < 8u ? 8u : r->cap * 2u);
  }
  if ((r->used + 1u) * 10u >= r->cap * 7u) {
    uint32_t ncap = (r->len * 2u >= r->cap) ? r->cap * 2u : r->cap;
    ss_rec_rehash(h, r, ncap);
  }
  uint32_t kh = ss_str_hash(key);
  uint32_t mask = r->cap - 1u;
  uint32_t slot = kh & mask;
  int32_t tomb = -1;
  while (true) {
    SsRecEntry* e = &r->entries[slot];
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
    } else if (e->key == key || (e->hash == kh && ss_str_eq(e->key, key))) {
      e->val = val;
      return;
    }
    slot = (slot + 1u) & mask;
  }
}

static SsRecEntry* ss_rec_find(SsRec* r, const char* k, uint32_t klen, uint32_t kh) {
  if (r->len == 0) return NULL;
  if (r->flags & SS_REC_FLAT) {
    for (uint32_t i = 0; i < r->len; i++) {
      SsRecEntry* e = &r->entries[i];
      if (e->state == 1 && e->key->len == klen && (klen == 0 || memcmp(e->key->ptr, k, klen) == 0)) {
        return e;
      }
    }
    return NULL;
  }
  uint32_t mask = r->cap - 1u;
  uint32_t slot = kh & mask;
  while (true) {
    SsRecEntry* e = &r->entries[slot];
    if (e->state == 0) return NULL;
    if (e->state == 1 && e->hash == kh && e->key->len == klen && (klen == 0 || memcmp(e->key->ptr, k, klen) == 0)) {
      return e;
    }
    slot = (slot + 1u) & mask;
  }
}

static inline SsRecEntry* ss_rec_find_sstr(SsRec* r, SsStr* key) {
  if (r->len == 0) return NULL;
  if (r->flags & SS_REC_FLAT) {
    for (uint32_t i = 0; i < r->len; i++) {
      SsRecEntry* e = &r->entries[i];
      if (e->key == key) return e;
    }
    for (uint32_t i = 0; i < r->len; i++) {
      SsRecEntry* e = &r->entries[i];
      if (e->state == 1 && ss_str_eq(e->key, key)) return e;
    }
    return NULL;
  }
  uint32_t kh = ss_str_hash(key);
  uint32_t mask = r->cap - 1u;
  uint32_t slot = kh & mask;
  while (true) {
    SsRecEntry* e = &r->entries[slot];
    if (e->state == 0) return NULL;
    if (e->state == 1 && (e->key == key || (e->hash == kh && ss_str_eq(e->key, key)))) {
      return e;
    }
    slot = (slot + 1u) & mask;
  }
}

SsVal ss_rec_make2(SsRtHeader* h, SsStr* k0, SsVal v0, SsStr* k1, SsVal v1) {
  uint8_t* raw = (uint8_t*)ss_arena_alloc(&h->arena, sizeof(SsRec) + sizeof(SsRecEntry) * 2u);
  SsRec* r = (SsRec*)raw;
  SsRecEntry* e = (SsRecEntry*)(r + 1);
  r->rc = 1;
  r->len = 2;
  r->used = 2;
  r->cap = 2;
  r->flags = SS_STR_ARENA | SS_REC_FLAT | SS_REC_INLINE;
  r->entries = e;
  ss_freeze_builder(v0); ss_freeze_builder(v1);
  e[0] = (SsRecEntry){ k0, v0, k0->hash, 1 };
  e[1] = (SsRecEntry){ k1, v1, k1->hash, 1 };
  return ss_tag_ptr(SS_TAG_REC, r);
}

SsVal ss_rec_make3(SsRtHeader* h, SsStr* k0, SsVal v0, SsStr* k1, SsVal v1, SsStr* k2, SsVal v2) {
  uint8_t* raw = (uint8_t*)ss_arena_alloc(&h->arena, sizeof(SsRec) + sizeof(SsRecEntry) * 3u);
  SsRec* r = (SsRec*)raw;
  SsRecEntry* e = (SsRecEntry*)(r + 1);
  r->rc = 1;
  r->len = 3;
  r->used = 3;
  r->cap = 3;
  r->flags = SS_STR_ARENA | SS_REC_FLAT | SS_REC_INLINE;
  r->entries = e;
  ss_freeze_builder(v0); ss_freeze_builder(v1); ss_freeze_builder(v2);
  e[0] = (SsRecEntry){ k0, v0, k0->hash, 1 };
  e[1] = (SsRecEntry){ k1, v1, k1->hash, 1 };
  e[2] = (SsRecEntry){ k2, v2, k2->hash, 1 };
  return ss_tag_ptr(SS_TAG_REC, r);
}

SsVal ss_rec_make4(SsRtHeader* h, SsStr* k0, SsVal v0, SsStr* k1, SsVal v1, SsStr* k2, SsVal v2, SsStr* k3, SsVal v3) {
  uint8_t* raw = (uint8_t*)ss_arena_alloc(&h->arena, sizeof(SsRec) + sizeof(SsRecEntry) * 4u);
  SsRec* r = (SsRec*)raw;
  SsRecEntry* e = (SsRecEntry*)(r + 1);
  r->rc = 1;
  r->len = 4;
  r->used = 4;
  r->cap = 4;
  r->flags = SS_STR_ARENA | SS_REC_FLAT | SS_REC_INLINE;
  r->entries = e;
  ss_freeze_builder(v0); ss_freeze_builder(v1); ss_freeze_builder(v2); ss_freeze_builder(v3);
  e[0] = (SsRecEntry){ k0, v0, k0->hash, 1 };
  e[1] = (SsRecEntry){ k1, v1, k1->hash, 1 };
  e[2] = (SsRecEntry){ k2, v2, k2->hash, 1 };
  e[3] = (SsRecEntry){ k3, v3, k3->hash, 1 };
  return ss_tag_ptr(SS_TAG_REC, r);
}

SsVal ss_rec_new_cap(SsRtHeader* h, uint32_t cap) {
  return ss_tag_ptr(SS_TAG_REC, ss_rec_alloc_arena(h, cap));
}

SsVal ss_rec_new(SsRtHeader* h) {
  return ss_tag_ptr(SS_TAG_REC, ss_rec_alloc_arena(h, 8));
}

static SsRec* ss_struct_to_rec_arena(SsRtHeader* h, SsVal sv) {
  SsStruct* st = ss_as_struct(sv);
  uint32_t nf = st->desc->nfields;
  uint32_t cap = 8u;
  while (cap < nf * 2u) cap <<= 1u;
  SsRec* dst = ss_rec_alloc_arena(h, cap);
  for (uint32_t i = 0; i < nf; i++) {
    ss_rec_put_inplace(h, dst, (SsStr*)st->desc->field_names[i], st->fields[i]);
  }
  return dst;
}

SsVal ss_rec_set_sstr(SsRtHeader* h, SsVal rv, SsStr* ks, SsVal val) {
  if (ss_is_struct_v(rv)) {
    SsRec* dst = ss_struct_to_rec_arena(h, rv);
    ss_rec_put_inplace(h, dst, ks, val);
    return ss_tag_ptr(SS_TAG_REC, dst);
  }
  ss_rec_put_inplace(h, ss_as_rec(rv), ks, val);
  return rv;
}

SsVal ss_rec_set_lit(SsRtHeader* h, SsVal rv, const char* k, uint32_t klen, SsVal val) {
  SsRec* r = ss_as_rec(rv);
  SsStr* ks = ss_str_alloc_arena(h, k, klen, is_all_ascii(k, klen) ? SS_STR_ASCII : 0u);
  ss_rec_put_inplace(h, r, ks, val);
  return rv;
}

static SsRec* ss_rec_clone_arena(SsRtHeader* h, SsRec* src) {
  if (src && (src->flags & SS_REC_FLAT)) {
    SsRec* dst = ss_rec_alloc_arena(h, 8u);
    for (uint32_t i = 0; i < src->len; i++) {
      if (src->entries[i].state == 1) ss_rec_put_inplace(h, dst, src->entries[i].key, src->entries[i].val);
    }
    return dst;
  }
  SsRec* dst = ss_rec_alloc_arena(h, src ? src->cap : 8u);
  if (src) {
    dst->len = src->len;
    dst->used = src->used;
    memcpy(dst->entries, src->entries, sizeof(SsRecEntry) * src->cap);
  }
  return dst;
}

static SsVal ss_map_get_fwd(SsRtHeader* h, SsVal mv, SsVal kv);
static SsVal ss_map_set_fwd(SsRtHeader* h, SsVal mv, SsVal kv, SsVal val);
static int32_t ss_map_del_fwd(SsRtHeader* h, SsVal mv, SsVal kv);
static int32_t ss_map_has_fwd(SsRtHeader* h, SsVal mv, SsVal kv);
static SsVal ss_map_keys_fwd(SsRtHeader* h, SsVal mv);

SsVal ss_rec_set_dyn(SsRtHeader* h, SsVal rv, SsVal kv, SsVal val) {
  if (ss_is_rec_v(rv) && (ss_as_rec(rv)->flags & SS_REC_MAP)) {
    return ss_map_set_fwd(h, rv, kv, val);
  }
  SsStr* key = ss_val_to_sstr(h, kv);
  if (ss_is_struct_v(rv)) {
    SsRec* dst = ss_struct_to_rec_arena(h, rv);
    if (!is_proto_key(key->ptr, key->len)) ss_rec_put_inplace(h, dst, key, val);
    return ss_tag_ptr(SS_TAG_REC, dst);
  }
  SsRec* src = ss_is_rec_v(rv) ? ss_as_rec(rv) : NULL;
  if (is_proto_key(key->ptr, key->len)) {
    return ss_tag_ptr(SS_TAG_REC, ss_rec_clone_arena(h, src));
  }
  /* Copy-on-Write: mutate in place if uniquely owned in step arena! */
  SsRec* dst = (src && src->rc == 1 && (src->flags & SS_STR_ARENA)) ? src : ss_rec_clone_arena(h, src);
  ss_rec_put_inplace(h, dst, key, val);
  return ss_tag_ptr(SS_TAG_REC, dst);
}

SsVal ss_rec_del_dyn(SsRtHeader* h, SsVal rv, SsVal kv) {
  if (ss_is_rec_v(rv) && (ss_as_rec(rv)->flags & SS_REC_MAP)) {
    return ss_map_del_fwd(h, rv, kv) ? SS_TRUE : SS_FALSE;
  }
  SsStr* key = ss_val_to_sstr(h, kv);
  SsRec* dst;
  if (ss_is_struct_v(rv)) {
    dst = ss_struct_to_rec_arena(h, rv);
  } else {
    SsRec* src = ss_is_rec_v(rv) ? ss_as_rec(rv) : NULL;
    dst = (src && src->rc == 1 && (src->flags & SS_STR_ARENA) && !(src->flags & SS_REC_FLAT))
              ? src
              : ss_rec_clone_arena(h, src);
  }
  SsRecEntry* e = ss_rec_find(dst, key->ptr, key->len, ss_str_hash(key));
  if (e) {
    e->state = 2;
    dst->len--;
  }
  return ss_tag_ptr(SS_TAG_REC, dst);
}

/* ===================== Contiguous Typed Arrays & Cursor ===================== */

static inline uint8_t ss_elem_size_for(int32_t kind) {
  switch (kind) {
    case SS_ELEM_U8: case SS_ELEM_I8: case SS_ELEM_BOOL: return 1;
    case SS_ELEM_U16: case SS_ELEM_I16: return 2;
    case SS_ELEM_U32: case SS_ELEM_I32: case SS_ELEM_F32: return 4;
    default: return 8;
  }
}

static inline SsVal ss_tbuf_read_elem(const SsTypedBuf* tb, uint32_t idx) {
  const uint8_t* p = tb->data + (size_t)idx * (size_t)tb->elem_size;
  switch (tb->elem_kind) {
    case SS_ELEM_U8:   return ss_box_f64((double)(*p));
    case SS_ELEM_I8:   return ss_box_f64((double)(*(const int8_t*)p));
    case SS_ELEM_U16:  { uint16_t x; memcpy(&x, p, 2); return ss_box_f64((double)x); }
    case SS_ELEM_I16:  { int16_t x; memcpy(&x, p, 2); return ss_box_f64((double)x); }
    case SS_ELEM_U32:  { uint32_t x; memcpy(&x, p, 4); return ss_box_f64((double)x); }
    case SS_ELEM_I32:  { int32_t x; memcpy(&x, p, 4); return ss_box_f64((double)x); }
    case SS_ELEM_U64:  { uint64_t x; memcpy(&x, p, 8); return ss_box_f64((double)x); }
    case SS_ELEM_I64:  { int64_t x; memcpy(&x, p, 8); return ss_box_f64((double)x); }
    case SS_ELEM_F32:  { float x; memcpy(&x, p, 4); return ss_box_f64((double)x); }
    case SS_ELEM_F64:  { double x; memcpy(&x, p, 8); return ss_box_f64(x); }
    case SS_ELEM_BOOL: return (*p) ? SS_TRUE : SS_FALSE;
    default:           { SsVal x; memcpy(&x, p, 8); return x; }
  }
}

static inline double ss_tbuf_read_f64(const SsTypedBuf* tb, uint32_t idx) {
  const uint8_t* p = tb->data + (size_t)idx * (size_t)tb->elem_size;
  switch (tb->elem_kind) {
    case SS_ELEM_U8:   return (double)(*p);
    case SS_ELEM_I8:   return (double)(*(const int8_t*)p);
    case SS_ELEM_U16:  { uint16_t x; memcpy(&x, p, 2); return (double)x; }
    case SS_ELEM_I16:  { int16_t x; memcpy(&x, p, 2); return (double)x; }
    case SS_ELEM_U32:  { uint32_t x; memcpy(&x, p, 4); return (double)x; }
    case SS_ELEM_I32:  { int32_t x; memcpy(&x, p, 4); return (double)x; }
    case SS_ELEM_U64:  { uint64_t x; memcpy(&x, p, 8); return (double)x; }
    case SS_ELEM_I64:  { int64_t x; memcpy(&x, p, 8); return (double)x; }
    case SS_ELEM_F32:  { float x; memcpy(&x, p, 4); return (double)x; }
    case SS_ELEM_F64:  { double x; memcpy(&x, p, 8); return x; }
    case SS_ELEM_BOOL: return (*p) ? 1.0 : 0.0;
    default:           { SsVal x; memcpy(&x, p, 8); return ss_unbox_f64(x); }
  }
}

static inline void ss_tbuf_write_elem(SsTypedBuf* tb, uint32_t idx, SsVal val) {
  uint8_t* p = tb->data + (size_t)idx * (size_t)tb->elem_size;
  switch (tb->elem_kind) {
    case SS_ELEM_U8:   *p = (uint8_t)((int64_t)ss_unbox_f64(val) & 0xff); break;
    case SS_ELEM_I8:   *(int8_t*)p = (int8_t)((int64_t)ss_unbox_f64(val)); break;
    case SS_ELEM_U16:  { uint16_t x = (uint16_t)((int64_t)ss_unbox_f64(val) & 0xffff); memcpy(p, &x, 2); break; }
    case SS_ELEM_I16:  { int16_t x = (int16_t)((int64_t)ss_unbox_f64(val)); memcpy(p, &x, 2); break; }
    case SS_ELEM_U32:  { uint32_t x = (uint32_t)((int64_t)ss_unbox_f64(val)); memcpy(p, &x, 4); break; }
    case SS_ELEM_I32:  { int32_t x = (int32_t)((int64_t)ss_unbox_f64(val)); memcpy(p, &x, 4); break; }
    case SS_ELEM_U64:  { uint64_t x = (uint64_t)ss_unbox_f64(val); memcpy(p, &x, 8); break; }
    case SS_ELEM_I64:  { int64_t x = (int64_t)ss_unbox_f64(val); memcpy(p, &x, 8); break; }
    case SS_ELEM_F32:  { float x = (float)ss_unbox_f64(val); memcpy(p, &x, 4); break; }
    case SS_ELEM_F64:  { double x = ss_unbox_f64(val); memcpy(p, &x, 8); break; }
    case SS_ELEM_BOOL: *p = ss_is_truthy(val) ? 1u : 0u; break;
    default:           memcpy(p, &val, 8); break;
  }
}

static inline void ss_tbuf_write_f64(SsTypedBuf* tb, uint32_t idx, double d) {
  uint8_t* p = tb->data + (size_t)idx * (size_t)tb->elem_size;
  switch (tb->elem_kind) {
    case SS_ELEM_U8:   *p = (uint8_t)((int64_t)d & 0xff); break;
    case SS_ELEM_I8:   *(int8_t*)p = (int8_t)((int64_t)d); break;
    case SS_ELEM_U16:  { uint16_t x = (uint16_t)((int64_t)d & 0xffff); memcpy(p, &x, 2); break; }
    case SS_ELEM_I16:  { int16_t x = (int16_t)((int64_t)d); memcpy(p, &x, 2); break; }
    case SS_ELEM_U32:  { uint32_t x = (uint32_t)((int64_t)d); memcpy(p, &x, 4); break; }
    case SS_ELEM_I32:  { int32_t x = (int32_t)((int64_t)d); memcpy(p, &x, 4); break; }
    case SS_ELEM_U64:  { uint64_t x = (uint64_t)d; memcpy(p, &x, 8); break; }
    case SS_ELEM_I64:  { int64_t x = (int64_t)d; memcpy(p, &x, 8); break; }
    case SS_ELEM_F32:  { float x = (float)d; memcpy(p, &x, 4); break; }
    case SS_ELEM_F64:  memcpy(p, &d, 8); break;
    case SS_ELEM_BOOL: *p = (d != 0.0) ? 1u : 0u; break;
    default:           { SsVal x = ss_box_f64(d); memcpy(p, &x, 8); break; }
  }
}

static void ss_tbuf_grow(SsRtHeader* h, SsTypedBuf* tb, uint32_t need) {
  if (tb->cap >= need && !(tb->flags & SS_TBUF_SLICE)) return;
  uint32_t ncap = tb->cap ? tb->cap * 2u : 16u;
  while (ncap < need) ncap *= 2u;
  size_t bytes = (size_t)ncap * (size_t)tb->elem_size;
  uint8_t* nd = (tb->flags & SS_STR_ARENA)
                    ? (uint8_t*)ss_arena_alloc(&h->arena, bytes)
                    : (uint8_t*)malloc(bytes);
  if (!nd) abort();
  if (tb->len > 0 && tb->data) memcpy(nd, tb->data, (size_t)tb->len * (size_t)tb->elem_size);
  if (!(tb->flags & (SS_STR_ARENA | SS_TBUF_SLICE))) free(tb->data);
  tb->data = nd;
  tb->cap = ncap;
  tb->flags &= ~SS_TBUF_SLICE;
}

SsVal ss_tbuf_new(SsRtHeader* h, int32_t elem_kind, int32_t len, int32_t cap, int32_t has_fill, SsVal fill_val) {
  if (len < 0) len = 0;
  if (cap < len) cap = len;
  if (cap < 8) cap = 8;
  uint8_t es = ss_elem_size_for(elem_kind);
  SsTypedBuf* tb = (SsTypedBuf*)ss_arena_alloc(&h->arena, sizeof(SsTypedBuf));
  tb->rc = 1;
  tb->len = (uint32_t)len;
  tb->cap = (uint32_t)cap;
  tb->flags = SS_STR_ARENA;
  tb->elem_kind = (uint8_t)elem_kind;
  tb->elem_size = es;
  tb->_pad = 0;
  size_t bytes = (size_t)cap * (size_t)es;
  tb->data = (uint8_t*)ss_arena_alloc(&h->arena, bytes);
  if (len > 0) {
    if (has_fill) {
      if (elem_kind == SS_ELEM_U8 || elem_kind == SS_ELEM_I8 || elem_kind == SS_ELEM_BOOL) {
        uint8_t bv = elem_kind == SS_ELEM_BOOL ? (ss_is_truthy(fill_val) ? 1u : 0u) : (uint8_t)((int64_t)ss_unbox_f64(fill_val) & 0xff);
        memset(tb->data, bv, (size_t)len);
      } else {
        for (uint32_t i = 0; i < (uint32_t)len; i++) ss_tbuf_write_elem(tb, i, fill_val);
      }
    } else if (elem_kind == SS_ELEM_VAL) {
      SsVal* vp = (SsVal*)tb->data;
      for (uint32_t i = 0; i < (uint32_t)len; i++) vp[i] = SS_NULL;
    } else {
      memset(tb->data, 0, (size_t)len * (size_t)es);
    }
  }
  return ss_tag_ptr(SS_TAG_TBUF, tb);
}

SsVal ss_tbuf_from_str(SsRtHeader* h, SsVal sv) {
  if (ss_is_tbuf_v(sv)) return sv;
  if (ss_is_str(sv)) {
    SsStr* s = ss_as_str(sv);
    SsVal out = ss_tbuf_new(h, SS_ELEM_U8, (int32_t)s->len, (int32_t)(s->len > 8 ? s->len : 8), 0, SS_NULL);
    if (s->len > 0) memcpy(ss_as_tbuf(out)->data, s->ptr, s->len);
    return out;
  }
  if (ss_is_num(sv)) {
    return ss_tbuf_new(h, SS_ELEM_U8, ss_unbox_i32(sv), ss_unbox_i32(sv), 0, SS_NULL);
  }
  return ss_tbuf_new(h, SS_ELEM_U8, 0, 16, 0, SS_NULL);
}

SsVal ss_tbuf_get_i32(SsRtHeader* h, SsVal tv, int32_t idx) {
  if (__builtin_expect(ss_is_tbuf_v(tv), 1)) {
    SsTypedBuf* tb = ss_as_tbuf(tv);
    if (__builtin_expect(idx < 0, 0)) idx += (int32_t)tb->len;
    if (__builtin_expect((uint32_t)idx >= tb->len, 0)) return SS_NULL;
    return ss_tbuf_read_elem(tb, (uint32_t)idx);
  }
  return h ? ss_get_index_i32(h, tv, idx) : SS_NULL;
}

double ss_tbuf_get_f64(SsVal tv, int32_t idx) {
  if (__builtin_expect(ss_is_tbuf_v(tv), 1)) {
    SsTypedBuf* tb = ss_as_tbuf(tv);
    if (__builtin_expect(idx < 0, 0)) idx += (int32_t)tb->len;
    if (__builtin_expect((uint32_t)idx >= tb->len, 0)) return 0.0;
    return ss_tbuf_read_f64(tb, (uint32_t)idx);
  }
  if (ss_is_list_v(tv)) {
    SsList* l = ss_as_list(tv);
    if (idx < 0) idx += (int32_t)l->len;
    if ((uint32_t)idx >= l->len) return 0.0;
    return ss_unbox_f64(l->items[idx]);
  }
  return 0.0;
}

void ss_tbuf_set_i32(SsRtHeader* h, SsVal tv, int32_t idx, SsVal val) {
  (void)h;
  if (__builtin_expect(ss_is_tbuf_v(tv), 1)) {
    SsTypedBuf* tb = ss_as_tbuf(tv);
    if (__builtin_expect(idx < 0, 0)) idx += (int32_t)tb->len;
    if (__builtin_expect((uint32_t)idx < tb->len, 1)) ss_tbuf_write_elem(tb, (uint32_t)idx, val);
    return;
  }
  if (ss_is_list_v(tv)) {
    SsList* l = ss_as_list(tv);
    if (idx < 0) idx += (int32_t)l->len;
    if ((uint32_t)idx < l->len) l->items[idx] = val;
  }
}

void ss_tbuf_set_f64(SsVal tv, int32_t idx, double val) {
  if (__builtin_expect(ss_is_tbuf_v(tv), 1)) {
    SsTypedBuf* tb = ss_as_tbuf(tv);
    if (__builtin_expect(idx < 0, 0)) idx += (int32_t)tb->len;
    if (__builtin_expect((uint32_t)idx < tb->len, 1)) ss_tbuf_write_f64(tb, (uint32_t)idx, val);
    return;
  }
  if (ss_is_list_v(tv)) {
    SsList* l = ss_as_list(tv);
    if (idx < 0) idx += (int32_t)l->len;
    if ((uint32_t)idx < l->len) l->items[idx] = ss_box_f64(val);
  }
}

void ss_tbuf_add_i32(SsRtHeader* h, SsVal tv, int32_t idx, int32_t op, SsVal val) {
  SsVal cur = ss_tbuf_get_i32(h, tv, idx);
  double nxt = (op == 1) ? (ss_unbox_f64(cur) + ss_unbox_f64(val)) : (ss_unbox_f64(cur) - ss_unbox_f64(val));
  ss_tbuf_set_f64(tv, idx, nxt);
}

SsVal ss_tbuf_push(SsRtHeader* h, SsVal tv, SsVal val) {
  if (__builtin_expect(ss_is_tbuf_v(tv), 1)) {
    SsTypedBuf* tb = ss_as_tbuf(tv);
    if (tb->elem_kind == SS_ELEM_U8 && ss_is_str(val)) {
      SsStr* s = ss_as_str(val);
      ss_tbuf_grow(h, tb, tb->len + s->len);
      if (s->len > 0) memcpy(tb->data + tb->len, s->ptr, s->len);
      tb->len += s->len;
      return tv;
    }
    if (tb->elem_kind == SS_ELEM_U8 && ss_is_tbuf_v(val) && ss_as_tbuf(val)->elem_kind == SS_ELEM_U8) {
      SsTypedBuf* src = ss_as_tbuf(val);
      ss_tbuf_grow(h, tb, tb->len + src->len);
      if (src->len > 0) memcpy(tb->data + tb->len, src->data, src->len);
      tb->len += src->len;
      return tv;
    }
    if (__builtin_expect(tb->len >= tb->cap || (tb->flags & SS_TBUF_SLICE), 0)) {
      ss_tbuf_grow(h, tb, tb->len + 1u);
    }
    ss_tbuf_write_elem(tb, tb->len++, val);
    return tv;
  }
  if (ss_is_list_v(tv)) {
    if (ss_as_list(tv)->flags & SS_STR_BUILDER) return ss_str_builder_push(h, tv, val);
    return ss_list_push(h, tv, val);
  }
  return tv;
}

SsVal ss_tbuf_push_byte(SsRtHeader* h, SsVal tv, int32_t b) {
  if (ss_is_tbuf_v(tv)) {
    SsTypedBuf* tb = ss_as_tbuf(tv);
    if (__builtin_expect(tb->len >= tb->cap || (tb->flags & SS_TBUF_SLICE), 0)) {
      ss_tbuf_grow(h, tb, tb->len + 1u);
    }
    tb->data[tb->len++] = (uint8_t)(b & 0xff);
    return tv;
  }
  return ss_str_builder_push_byte(h, tv, b);
}

/* mode: 0=u16be, 1=u16le, 2=u32be, 3=u32le, 4=u64be, 5=u64le, 6=u24be, 7=u24le */
SsVal ss_tbuf_push_endian(SsRtHeader* h, SsVal tv, int32_t mode, double val) {
  if (!ss_is_tbuf_v(tv)) return tv;
  SsTypedBuf* tb = ss_as_tbuf(tv);
  uint32_t nb = (mode <= 1) ? 2u : (mode <= 3) ? 4u : (mode <= 5) ? 8u : 3u;
  ss_tbuf_grow(h, tb, tb->len + nb);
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

double ss_bytes_read_endian(SsVal tv, int32_t mode, int32_t off) {
  const uint8_t* base = NULL;
  uint32_t len = 0;
  if (ss_is_tbuf_v(tv)) {
    SsTypedBuf* tb = ss_as_tbuf(tv);
    base = tb->data;
    len = tb->len * tb->elem_size;
  } else if (ss_is_str(tv)) {
    SsStr* s = ss_as_str(tv);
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

SsVal ss_tbuf_pop(SsRtHeader* h, SsVal tv) {
  (void)h;
  if (ss_is_tbuf_v(tv)) {
    SsTypedBuf* tb = ss_as_tbuf(tv);
    if (tb->len == 0) return SS_NULL;
    tb->len--;
    return ss_tbuf_read_elem(tb, tb->len);
  }
  if (ss_is_list_v(tv)) {
    SsList* l = ss_as_list(tv);
    if (l->len == 0) return SS_NULL;
    return l->items[--l->len];
  }
  return SS_NULL;
}

void ss_tbuf_swap(SsVal tv, int32_t i, int32_t j) {
  if (ss_is_tbuf_v(tv)) {
    SsTypedBuf* tb = ss_as_tbuf(tv);
    if (i < 0) i += (int32_t)tb->len;
    if (j < 0) j += (int32_t)tb->len;
    if ((uint32_t)i >= tb->len || (uint32_t)j >= tb->len || i == j) return;
    uint8_t tmp[8];
    uint8_t* pi = tb->data + (size_t)i * (size_t)tb->elem_size;
    uint8_t* pj = tb->data + (size_t)j * (size_t)tb->elem_size;
    memcpy(tmp, pi, tb->elem_size);
    memcpy(pi, pj, tb->elem_size);
    memcpy(pj, tmp, tb->elem_size);
  } else if (ss_is_list_v(tv)) {
    SsList* l = ss_as_list(tv);
    if (i < 0) i += (int32_t)l->len;
    if (j < 0) j += (int32_t)l->len;
    if ((uint32_t)i >= l->len || (uint32_t)j >= l->len || i == j) return;
    SsVal tmp = l->items[i];
    l->items[i] = l->items[j];
    l->items[j] = tmp;
  }
}

void ss_tbuf_fill(SsRtHeader* h, SsVal tv, SsVal val) {
  (void)h;
  if (ss_is_tbuf_v(tv)) {
    SsTypedBuf* tb = ss_as_tbuf(tv);
    for (uint32_t i = 0; i < tb->len; i++) ss_tbuf_write_elem(tb, i, val);
  } else if (ss_is_list_v(tv)) {
    SsList* l = ss_as_list(tv);
    for (uint32_t i = 0; i < l->len; i++) l->items[i] = val;
  }
}

SsVal ss_tbuf_extend(SsRtHeader* h, SsVal tv, SsVal src) {
  if (!ss_is_tbuf_v(tv)) return ss_list_extend(h, tv, src);
  SsTypedBuf* tb = ss_as_tbuf(tv);
  if (ss_is_tbuf_v(src)) {
    SsTypedBuf* sb = ss_as_tbuf(src);
    ss_tbuf_grow(h, tb, tb->len + sb->len);
    if (tb->elem_kind == sb->elem_kind) {
      if (sb->len > 0) memcpy(tb->data + (size_t)tb->len * tb->elem_size, sb->data, (size_t)sb->len * tb->elem_size);
      tb->len += sb->len;
    } else {
      for (uint32_t i = 0; i < sb->len; i++) ss_tbuf_write_elem(tb, tb->len++, ss_tbuf_read_elem(sb, i));
    }
    return tv;
  }
  if (ss_is_list_v(src)) {
    SsList* l = ss_as_list(src);
    ss_tbuf_grow(h, tb, tb->len + l->len);
    for (uint32_t i = 0; i < l->len; i++) ss_tbuf_write_elem(tb, tb->len++, l->items[i]);
    return tv;
  }
  if (tb->elem_kind == SS_ELEM_U8 && ss_is_str(src)) {
    SsStr* s = ss_as_str(src);
    ss_tbuf_grow(h, tb, tb->len + s->len);
    if (s->len > 0) memcpy(tb->data + tb->len, s->ptr, s->len);
    tb->len += s->len;
  }
  return tv;
}

SsVal ss_tbuf_consume(SsRtHeader* h, SsVal tv, int32_t n) {
  (void)h;
  if (!ss_is_tbuf_v(tv) || n <= 0) return tv;
  SsTypedBuf* tb = ss_as_tbuf(tv);
  uint32_t un = (uint32_t)n;
  if (un >= tb->len) {
    tb->len = 0;
    return tv;
  }
  if (tb->flags & (SS_TBUF_SLICE | SS_STR_STATIC)) {
    tb->data += (size_t)un * (size_t)tb->elem_size;
    tb->len -= un;
    if (tb->cap >= un) tb->cap -= un;
    return tv;
  }
  uint32_t rem = tb->len - un;
  memmove(tb->data, tb->data + (size_t)un * (size_t)tb->elem_size, (size_t)rem * (size_t)tb->elem_size);
  tb->len = rem;
  return tv;
}

SsVal ss_tbuf_slice(SsRtHeader* h, SsVal tv, int32_t lo, int32_t hi) {
  if (ss_is_tbuf_v(tv)) {
    SsTypedBuf* src = ss_as_tbuf(tv);
    int32_t n = (int32_t)src->len;
    clamp_slice(n, &lo, &hi);
    SsTypedBuf* sl = (SsTypedBuf*)ss_arena_alloc(&h->arena, sizeof(SsTypedBuf));
    sl->rc = 1;
    sl->len = (uint32_t)(hi - lo);
    sl->cap = (uint32_t)(hi - lo);
    sl->flags = SS_STR_ARENA | SS_TBUF_SLICE;
    sl->elem_kind = src->elem_kind;
    sl->elem_size = src->elem_size;
    sl->_pad = 0;
    sl->data = src->data + (size_t)lo * (size_t)src->elem_size;
    return ss_tag_ptr(SS_TAG_TBUF, sl);
  }
  return ss_str_slice3(h, tv, lo, hi);
}

SsVal ss_tbuf_to_str(SsRtHeader* h, SsVal tv) {
  if (ss_is_tbuf_v(tv)) {
    SsTypedBuf* tb = ss_as_tbuf(tv);
    return ss_tag_ptr(SS_TAG_STR, ss_str_copy_arena(h, (const char*)tb->data, tb->len));
  }
  return ss_str_builder_str(h, tv);
}

SsVal ss_cursor_new(SsRtHeader* h, SsVal input) {
  SsCursor* c = (SsCursor*)ss_arena_alloc(&h->arena, sizeof(SsCursor));
  c->pos = 0;
  c->flags = SS_STR_ARENA;
  if (ss_is_str(input)) {
    SsStr* s = ss_as_str(input);
    c->base = (const uint8_t*)s->ptr;
    c->len = s->len;
  } else if (ss_is_tbuf_v(input)) {
    SsTypedBuf* tb = ss_as_tbuf(input);
    c->base = tb->data;
    c->len = tb->len * tb->elem_size;
  } else {
    c->base = (const uint8_t*)"";
    c->len = 0;
  }
  return ss_tag_ptr(SS_TAG_CURSOR, c);
}

int32_t ss_cursor_remaining(SsVal cv) {
  if (!ss_is_cursor_v(cv)) return 0;
  SsCursor* c = ss_as_cursor(cv);
  return c->pos < c->len ? (int32_t)(c->len - c->pos) : 0;
}

int32_t ss_cursor_pos(SsVal cv) {
  return ss_is_cursor_v(cv) ? (int32_t)ss_as_cursor(cv)->pos : 0;
}

int32_t ss_cursor_len(SsVal cv) {
  return ss_is_cursor_v(cv) ? (int32_t)ss_as_cursor(cv)->len : 0;
}

int32_t ss_cursor_eof(SsVal cv) {
  if (!ss_is_cursor_v(cv)) return 1;
  SsCursor* c = ss_as_cursor(cv);
  return c->pos >= c->len ? 1 : 0;
}

int32_t ss_cursor_peek_byte(SsVal cv) {
  if (!ss_is_cursor_v(cv)) return -1;
  SsCursor* c = ss_as_cursor(cv);
  return c->pos < c->len ? (int32_t)c->base[c->pos] : -1;
}

int32_t ss_cursor_next_byte(SsVal cv) {
  if (!ss_is_cursor_v(cv)) return -1;
  SsCursor* c = ss_as_cursor(cv);
  return c->pos < c->len ? (int32_t)c->base[c->pos++] : -1;
}

int32_t ss_cursor_skip_ws(SsVal cv) {
  if (!ss_is_cursor_v(cv)) return 0;
  SsCursor* c = ss_as_cursor(cv);
  uint32_t start = c->pos;
  while (c->pos < c->len) {
    uint8_t ch = c->base[c->pos];
    if (ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n') c->pos++;
    else break;
  }
  return (int32_t)(c->pos - start);
}

int32_t ss_cursor_skip_until(SsVal cv, int32_t b) {
  if (!ss_is_cursor_v(cv)) return 0;
  SsCursor* c = ss_as_cursor(cv);
  if (c->pos >= c->len) return (int32_t)c->pos;
  const void* hit = memchr(c->base + c->pos, b & 0xff, c->len - c->pos);
  if (hit) c->pos = (uint32_t)((const uint8_t*)hit - c->base);
  else c->pos = c->len;
  return (int32_t)c->pos;
}

int32_t ss_cursor_eat(SsVal cv, SsVal pat) {
  if (!ss_is_cursor_v(cv)) return 0;
  SsCursor* c = ss_as_cursor(cv);
  if (ss_is_num(pat)) {
    uint8_t b = (uint8_t)(ss_unbox_i32(pat) & 0xff);
    if (c->pos < c->len && c->base[c->pos] == b) { c->pos++; return 1; }
    return 0;
  }
  if (ss_is_str(pat)) {
    SsStr* p = ss_as_str(pat);
    if (c->pos + p->len <= c->len && (p->len == 0 || memcmp(c->base + c->pos, p->ptr, p->len) == 0)) {
      c->pos += p->len;
      return 1;
    }
  }
  return 0;
}

SsVal ss_cursor_take_until(SsRtHeader* h, SsVal cv, int32_t b) {
  if (!ss_is_cursor_v(cv)) return ss_tag_ptr(SS_TAG_STR, &SS_EMPTY_STR);
  SsCursor* c = ss_as_cursor(cv);
  uint32_t start = c->pos;
  if (c->pos < c->len) {
    const void* hit = memchr(c->base + c->pos, b & 0xff, c->len - c->pos);
    if (hit) c->pos = (uint32_t)((const uint8_t*)hit - c->base);
    else c->pos = c->len;
  }
  uint32_t n = c->pos - start;
  if (n == 0) return ss_tag_ptr(SS_TAG_STR, &SS_EMPTY_STR);
  return ss_tag_ptr(SS_TAG_STR, ss_str_alloc_arena(h, (const char*)(c->base + start), n, is_all_ascii((const char*)(c->base + start), n) ? SS_STR_ASCII : 0u));
}

SsVal ss_cursor_slice(SsRtHeader* h, SsVal cv, int32_t lo, int32_t hi) {
  if (!ss_is_cursor_v(cv)) return ss_tag_ptr(SS_TAG_STR, &SS_EMPTY_STR);
  SsCursor* c = ss_as_cursor(cv);
  clamp_slice((int32_t)c->len, &lo, &hi);
  uint32_t n = (uint32_t)(hi - lo);
  if (n == 0) return ss_tag_ptr(SS_TAG_STR, &SS_EMPTY_STR);
  return ss_tag_ptr(SS_TAG_STR, ss_str_alloc_arena(h, (const char*)(c->base + lo), n, is_all_ascii((const char*)(c->base + lo), n) ? SS_STR_ASCII : 0u));
}

/* ===================== Nominal Packed Structs ===================== */

static inline int32_t ss_struct_find_slot_sstr(const SsStructDesc* d, const SsStr* key) {
  for (uint32_t i = 0; i < d->nfields; i++) {
    const SsStr* fn = d->field_names[i];
    if (fn == key) return (int32_t)i;
    if (fn->len == key->len && (fn->len == 0 || memcmp(fn->ptr, key->ptr, fn->len) == 0)) return (int32_t)i;
  }
  return -1;
}

static inline int32_t ss_struct_find_slot_lit(const SsStructDesc* d, const char* k, uint32_t klen) {
  for (uint32_t i = 0; i < d->nfields; i++) {
    const SsStr* fn = d->field_names[i];
    if (fn->len == klen && (klen == 0 || memcmp(fn->ptr, k, klen) == 0)) return (int32_t)i;
  }
  return -1;
}

SsVal ss_struct_new(SsRtHeader* h, const SsStructDesc* desc) {
  size_t sz = sizeof(SsStruct) + sizeof(SsVal) * (size_t)desc->nfields;
  SsStruct* st = (SsStruct*)ss_arena_alloc(&h->arena, sz);
  st->rc = 1;
  st->flags = SS_STR_ARENA;
  st->desc = desc;
  for (uint32_t i = 0; i < desc->nfields; i++) st->fields[i] = SS_NULL;
  return ss_tag_ptr(SS_TAG_STRUCT, st);
}

SsVal ss_struct_clone(SsRtHeader* h, SsVal sv) {
  if (!ss_is_struct_v(sv)) return sv;
  SsStruct* src = ss_as_struct(sv);
  const SsStructDesc* desc = src->desc;
  size_t sz = sizeof(SsStruct) + sizeof(SsVal) * (size_t)desc->nfields;
  SsStruct* dst = (SsStruct*)ss_arena_alloc(&h->arena, sz);
  dst->rc = 1;
  dst->flags = SS_STR_ARENA;
  dst->desc = desc;
  if (desc->nfields > 0) memcpy(dst->fields, src->fields, sizeof(SsVal) * (size_t)desc->nfields);
  return ss_tag_ptr(SS_TAG_STRUCT, dst);
}

SsVal ss_struct_set_sstr(SsRtHeader* h, SsVal sv, SsStr* key, SsVal val) {
  (void)h;
  if (!ss_is_struct_v(sv)) return sv;
  SsStruct* st = ss_as_struct(sv);
  int32_t idx = ss_struct_find_slot_sstr(st->desc, key);
  if (idx >= 0) st->fields[idx] = val;
  return sv;
}

int32_t ss_is_struct_desc(SsVal v, const SsStructDesc* desc) {
  if (!ss_is_struct_v(v)) return 0;
  return ss_as_struct(v)->desc == desc ? 1 : 0;
}

SsVal ss_with_clone(SsRtHeader* h, SsVal base) {
  if (ss_is_struct_v(base)) return ss_struct_clone(h, base);
  if (ss_is_rec_v(base)) return ss_tag_ptr(SS_TAG_REC, ss_rec_clone_arena(h, ss_as_rec(base)));
  return ss_rec_new(h);
}

SsVal ss_with_set_sstr(SsRtHeader* h, SsVal obj, SsStr* key, SsVal val) {
  if (ss_is_struct_v(obj)) return ss_struct_set_sstr(h, obj, key, val);
  return ss_rec_set_sstr(h, obj, key, val);
}

SsVal ss_rec_merge(SsRtHeader* h, SsVal rv, SsVal src_v) {
  SsRec* dst = ss_as_rec(rv);
  if (ss_is_struct_v(src_v)) {
    SsStruct* st = ss_as_struct(src_v);
    for (uint32_t i = 0; i < st->desc->nfields; i++) {
      ss_rec_put_inplace(h, dst, (SsStr*)st->desc->field_names[i], st->fields[i]);
    }
    return rv;
  }
  if (!ss_is_rec_v(src_v)) return rv;
  SsRec* src = ss_as_rec(src_v);
  for (uint32_t i = 0; i < src->cap; i++) {
    if (src->entries[i].state == 1) {
      ss_rec_put_inplace(h, dst, src->entries[i].key, src->entries[i].val);
    }
  }
  return rv;
}

int32_t ss_is_record(SsVal v) {
  return (ss_is_rec_v(v) || ss_is_struct_v(v)) ? 1 : 0;
}

int32_t ss_has_prop_sstr(SsVal obj, SsStr* key) {
  if (ss_is_rec_v(obj)) return ss_rec_find_sstr(ss_as_rec(obj), key) != NULL ? 1 : 0;
  if (ss_is_struct_v(obj)) return ss_struct_find_slot_sstr(ss_as_struct(obj)->desc, key) >= 0 ? 1 : 0;
  return 0;
}

int32_t ss_has_prop_h(SsVal obj, const char* k, uint32_t klen, uint32_t hash) {
  if (ss_is_rec_v(obj)) return ss_rec_find(ss_as_rec(obj), k, klen, hash) != NULL ? 1 : 0;
  if (ss_is_struct_v(obj)) return ss_struct_find_slot_lit(ss_as_struct(obj)->desc, k, klen) >= 0 ? 1 : 0;
  return 0;
}

int32_t ss_has_prop_lit(SsVal obj, const char* k, uint32_t klen) {
  if (ss_is_rec_v(obj)) {
    SsRec* r = ss_as_rec(obj);
    if (r->flags & SS_REC_MAP) return 0;
    return ss_rec_find(r, k, klen, fnv1a_32(k, klen)) != NULL ? 1 : 0;
  }
  if (ss_is_struct_v(obj)) return ss_struct_find_slot_lit(ss_as_struct(obj)->desc, k, klen) >= 0 ? 1 : 0;
  return 0;
}

SsVal ss_get_prop_sstr(SsRtHeader* h, SsVal obj, SsStr* key) {
  (void)h;
  if (__builtin_expect(ss_is_cursor_v(obj), 0)) {
    if (key->len == 3 && memcmp(key->ptr, "pos", 3) == 0) return ss_box_f64((double)ss_as_cursor(obj)->pos);
    if (key->len == 3 && memcmp(key->ptr, "len", 3) == 0) return ss_box_f64((double)ss_as_cursor(obj)->len);
    return SS_NULL;
  }
  if (__builtin_expect(ss_is_struct_v(obj), 0)) {
    SsStruct* st = ss_as_struct(obj);
    int32_t idx = ss_struct_find_slot_sstr(st->desc, key);
    return idx >= 0 ? st->fields[idx] : SS_NULL;
  }
  if (__builtin_expect(ss_is_rec_v(obj), 1)) {
    SsRecEntry* e = ss_rec_find_sstr(ss_as_rec(obj), key);
    return e ? e->val : SS_NULL;
  }
  if (key->len == 7 && memcmp(key->ptr, "byteLen", 7) == 0 && ss_is_str(obj)) {
    return ss_box_f64((double)ss_as_str(obj)->len);
  }
  return SS_NULL;
}

SsVal ss_get_prop_h(SsRtHeader* h, SsVal obj, const char* k, uint32_t klen, uint32_t hash) {
  (void)h;
  if (__builtin_expect(ss_is_cursor_v(obj), 0)) {
    if (klen == 3 && memcmp(k, "pos", 3) == 0) return ss_box_f64((double)ss_as_cursor(obj)->pos);
    if (klen == 3 && memcmp(k, "len", 3) == 0) return ss_box_f64((double)ss_as_cursor(obj)->len);
    return SS_NULL;
  }
  if (__builtin_expect(ss_is_struct_v(obj), 0)) {
    SsStruct* st = ss_as_struct(obj);
    int32_t idx = ss_struct_find_slot_lit(st->desc, k, klen);
    return idx >= 0 ? st->fields[idx] : SS_NULL;
  }
  if (__builtin_expect(ss_is_rec_v(obj), 1)) {
    SsRecEntry* e = ss_rec_find(ss_as_rec(obj), k, klen, hash);
    return e ? e->val : SS_NULL;
  }
  if (klen == 7 && memcmp(k, "byteLen", 7) == 0 && ss_is_str(obj)) return ss_box_f64((double)ss_as_str(obj)->len);
  return SS_NULL;
}

SsVal ss_get_prop_lit(SsRtHeader* h, SsVal obj, const char* k, uint32_t klen) {
  (void)h;
  if (ss_is_null(obj)) return SS_NULL;
  if (klen == 3 && memcmp(k, "len", 3) == 0) return ss_box_f64((double)ss_val_len(obj));
  if (ss_is_cursor_v(obj)) {
    if (klen == 3 && memcmp(k, "pos", 3) == 0) return ss_box_f64((double)ss_as_cursor(obj)->pos);
    return SS_NULL;
  }
  if (klen == 7 && memcmp(k, "byteLen", 7) == 0 && ss_is_str(obj)) return ss_box_f64((double)ss_as_str(obj)->len);
  if (ss_is_struct_v(obj)) {
    SsStruct* st = ss_as_struct(obj);
    int32_t idx = ss_struct_find_slot_lit(st->desc, k, klen);
    return idx >= 0 ? st->fields[idx] : SS_NULL;
  }
  if (ss_is_rec_v(obj)) {
    SsRecEntry* e = ss_rec_find(ss_as_rec(obj), k, klen, fnv1a_32(k, klen));
    return e ? e->val : SS_NULL;
  }
  return SS_NULL;
}

SsVal ss_get_index_i32(SsRtHeader* h, SsVal obj, int32_t i) {
  if (__builtin_expect(ss_is_tbuf_v(obj), 0)) {
    return ss_tbuf_get_i32(h, obj, i);
  }
  if (__builtin_expect(ss_is_list_v(obj), 1)) {
    SsList* l = ss_as_list(obj);
    if (__builtin_expect(i < 0, 0)) i += (int32_t)l->len;
    return __builtin_expect((uint32_t)i < l->len, 1) ? l->items[i] : SS_NULL;
  }
  if (ss_is_str(obj)) {
    SsStr* s = ss_as_str(obj);
    if (i < 0) i += (int32_t)s->len;
    if (i < 0 || (uint32_t)i >= s->len) return SS_NULL;
    return ss_tag_ptr(SS_TAG_STR, ss_str_alloc_arena(h, s->ptr + i, 1, s->flags & SS_STR_ASCII));
  }
  if (ss_is_rec_v(obj)) {
    SsVal kv = ss_to_str(h, ss_box_f64((double)i));
    SsStr* key = ss_as_str(kv);
    SsRecEntry* e = ss_rec_find(ss_as_rec(obj), key->ptr, key->len, ss_str_hash(key));
    return e ? e->val : SS_NULL;
  }
  return SS_NULL;
}

SsVal ss_get_index(SsRtHeader* h, SsVal obj, SsVal idx_v) {
  if (ss_is_tbuf_v(obj) && ss_is_num(idx_v)) {
    return ss_tbuf_get_i32(h, obj, ss_unbox_i32(idx_v));
  }
  if (ss_is_list_v(obj) && ss_is_num(idx_v)) {
    SsList* l = ss_as_list(obj);
    int32_t i = ss_unbox_i32(idx_v);
    if (i < 0) i += (int32_t)l->len;
    return (i >= 0 && (uint32_t)i < l->len) ? l->items[i] : SS_NULL;
  }
  if (ss_is_str(obj) && ss_is_num(idx_v)) {
    SsStr* s = ss_as_str(obj);
    int32_t i = ss_unbox_i32(idx_v);
    if (i < 0) i += (int32_t)s->len;
    if (i < 0 || (uint32_t)i >= s->len) return SS_NULL;
    return ss_tag_ptr(SS_TAG_STR, ss_str_alloc_arena(h, s->ptr + i, 1, s->flags & SS_STR_ASCII));
  }
  if (ss_is_struct_v(obj)) {
    SsStr* key = ss_val_to_sstr(h, idx_v);
    SsStruct* st = ss_as_struct(obj);
    int32_t idx = ss_struct_find_slot_sstr(st->desc, key);
    return idx >= 0 ? st->fields[idx] : SS_NULL;
  }
  if (ss_is_rec_v(obj)) {
    if (ss_as_rec(obj)->flags & SS_REC_MAP) return ss_map_get_fwd(h, obj, idx_v);
    SsStr* key = ss_val_to_sstr(h, idx_v);
    SsRecEntry* e = ss_rec_find(ss_as_rec(obj), key->ptr, key->len, ss_str_hash(key));
    return e ? e->val : SS_NULL;
  }
  return SS_NULL;
}

SsVal ss_rec_keys(SsRtHeader* h, SsVal obj) {
  SsVal out = ss_list_new(h);
  if (ss_is_struct_v(obj)) {
    SsStruct* st = ss_as_struct(obj);
    for (uint32_t i = 0; i < st->desc->nfields; i++) {
      ss_list_push(h, out, ss_tag_ptr(SS_TAG_STR, st->desc->field_names[i]));
    }
    return out;
  }
  if (!ss_is_rec_v(obj)) return out;
  SsRec* r = ss_as_rec(obj);
  if (r->flags & SS_REC_MAP) return ss_map_keys_fwd(h, obj);
  for (uint32_t i = 0; i < r->cap; i++) {
    if (r->entries[i].state == 1) ss_list_push(h, out, ss_tag_ptr(SS_TAG_STR, r->entries[i].key));
  }
  return out;
}

SsVal ss_rec_values(SsRtHeader* h, SsVal obj) {
  SsVal out = ss_list_new(h);
  if (ss_is_struct_v(obj)) {
    SsStruct* st = ss_as_struct(obj);
    for (uint32_t i = 0; i < st->desc->nfields; i++) {
      ss_list_push(h, out, st->fields[i]);
    }
    return out;
  }
  if (!ss_is_rec_v(obj)) return out;
  SsRec* r = ss_as_rec(obj);
  for (uint32_t i = 0; i < r->cap; i++) {
    if (r->entries[i].state == 1) ss_list_push(h, out, r->entries[i].val);
  }
  return out;
}

SsVal ss_rec_entries(SsRtHeader* h, SsVal obj) {
  SsVal out = ss_list_new(h);
  if (ss_is_struct_v(obj)) {
    SsStruct* st = ss_as_struct(obj);
    for (uint32_t i = 0; i < st->desc->nfields; i++) {
      SsVal ent = ss_rec_new(h);
      ss_rec_set_lit(h, ent, "key", 3, ss_tag_ptr(SS_TAG_STR, st->desc->field_names[i]));
      ss_rec_set_lit(h, ent, "value", 5, st->fields[i]);
      ss_list_push(h, out, ent);
    }
    return out;
  }
  if (!ss_is_rec_v(obj)) return out;
  SsRec* r = ss_as_rec(obj);
  for (uint32_t i = 0; i < r->cap; i++) {
    if (r->entries[i].state == 1) {
      SsVal ent = ss_rec_new(h);
      ss_rec_set_lit(h, ent, "key", 3, ss_tag_ptr(SS_TAG_STR, r->entries[i].key));
      ss_rec_set_lit(h, ent, "value", 5, r->entries[i].val);
      ss_list_push(h, out, ent);
    }
  }
  return out;
}

/* ===================== Durable Heap Promotion & Release ===================== */

static void ss_defer_push(SsRtHeader* h, SsVal old) {
  if (ss_is_num(old) || ss_is_null(old) || ss_is_bool(old)) return;
  if (ss_is_str(old) && (ss_as_str(old)->flags & (SS_STR_STATIC | SS_STR_ARENA))) return;
  if (__builtin_expect(h->defer_len >= h->defer_cap, 0)) {
    uint32_t ncap = h->defer_cap ? h->defer_cap * 2u : 16u;
    h->defer_free = (SsVal*)realloc(h->defer_free, sizeof(SsVal) * ncap);
    h->defer_cap = ncap;
  }
  h->defer_free[h->defer_len++] = old;
}

static void ss_release(SsVal v) {
  if (ss_is_num(v) || ss_is_null(v) || ss_is_bool(v)) return;
  if (ss_is_str(v)) {
    SsStr* s = ss_as_str(v);
    if (!(s->flags & (SS_STR_ARENA | SS_STR_STATIC)) && --s->rc == 0) free(s);
  } else if (ss_is_list_v(v)) {
    SsList* l = ss_as_list(v);
    if (!(l->flags & SS_STR_ARENA) && --l->rc == 0) {
      for (uint32_t i = 0; i < l->len; i++) ss_release(l->items[i]);
      free(l->items);
      free(l);
    }
  } else if (ss_is_rec_v(v)) {
    SsRec* r = ss_as_rec(v);
    if (!(r->flags & SS_STR_ARENA) && --r->rc == 0) {
      if (r->flags & SS_REC_MAP) {
        extern void ss_map_free_fwd(SsRec* r);
        ss_map_free_fwd(r);
        return;
      }
      uint32_t lim = (r->flags & SS_REC_FLAT) ? r->len : r->cap;
      for (uint32_t i = 0; i < lim; i++) {
        if (r->entries[i].state == 1) {
          ss_release(ss_tag_ptr(SS_TAG_STR, r->entries[i].key));
          ss_release(r->entries[i].val);
        }
      }
      if (!(r->flags & SS_REC_INLINE)) free(r->entries);
      free(r);
    }
  } else if (ss_is_struct_v(v)) {
    SsStruct* st = ss_as_struct(v);
    if (!(st->flags & SS_STR_ARENA) && --st->rc == 0) {
      for (uint32_t i = 0; i < st->desc->nfields; i++) ss_release(st->fields[i]);
      free(st);
    }
  } else if (ss_is_tbuf_v(v)) {
    SsTypedBuf* tb = ss_as_tbuf(v);
    if (!(tb->flags & SS_STR_ARENA) && --tb->rc == 0) {
      if (tb->elem_kind == SS_ELEM_VAL) {
        SsVal* vp = (SsVal*)tb->data;
        for (uint32_t i = 0; i < tb->len; i++) ss_release(vp[i]);
      }
      if (!(tb->flags & SS_TBUF_SLICE)) free(tb->data);
      free(tb);
    }
  }
}

SsVal ss_promote(SsRtHeader* h, SsVal v) {
  (void)h;
  if (ss_is_num(v) || ss_is_null(v) || ss_is_bool(v)) return v;
  if (ss_is_str(v)) {
    SsStr* s = ss_as_str(v);
    if (s->flags & SS_STR_STATIC) return v; /* .rodata constant: zero-cost no-op! */
    if (!(s->flags & SS_STR_ARENA)) { s->rc++; return v; }
    SsStr* hs = (SsStr*)malloc(sizeof(SsStr) + (size_t)s->len + 1u);
    if (!hs) abort();
    char* data = (char*)(hs + 1);
    if (s->len > 0) memcpy(data, s->ptr, s->len);
    data[s->len] = '\0';
    hs->rc = 1;
    hs->len = s->len;
    hs->flags = s->flags & ~(SS_STR_ARENA | SS_STR_BUILDER);
    hs->hash = s->hash;
    hs->ptr = data;
    return ss_tag_ptr(SS_TAG_STR, hs);
  }
  if (ss_is_list_v(v)) {
    SsList* l = ss_as_list(v);
    if (!(l->flags & SS_STR_ARENA)) { l->rc++; return v; }
    SsList* hl = (SsList*)malloc(sizeof(SsList));
    if (!hl) abort();
    hl->rc = 1;
    hl->len = l->len;
    hl->cap = l->len > 8u ? l->len : 8u;
    hl->flags = 0;
    hl->items = (SsVal*)malloc(sizeof(SsVal) * hl->cap);
    for (uint32_t i = 0; i < l->len; i++) hl->items[i] = ss_promote(h, l->items[i]);
    return ss_tag_ptr(SS_TAG_LIST, hl);
  }
  if (ss_is_rec_v(v)) {
    SsRec* r = ss_as_rec(v);
    if (!(r->flags & SS_STR_ARENA)) { r->rc++; return v; }
    /* Single-allocation flat promoted record for small (<= 4 key) records! */
    if (r->flags & SS_REC_FLAT) {
      SsRec* hr = (SsRec*)malloc(sizeof(SsRec) + sizeof(SsRecEntry) * r->len);
      if (!hr) abort();
      SsRecEntry* ent = (SsRecEntry*)(hr + 1);
      hr->rc = 1;
      hr->len = r->len;
      hr->used = r->len;
      hr->cap = r->len;
      hr->flags = SS_REC_FLAT | SS_REC_INLINE;
      hr->entries = ent;
      for (uint32_t i = 0; i < r->len; i++) {
        ent[i].key = ss_as_str(ss_promote(h, ss_tag_ptr(SS_TAG_STR, r->entries[i].key)));
        ent[i].val = ss_promote(h, r->entries[i].val);
        ent[i].hash = r->entries[i].hash;
        ent[i].state = 1;
      }
      return ss_tag_ptr(SS_TAG_REC, hr);
    }
    SsRec* hr = (SsRec*)malloc(sizeof(SsRec));
    if (!hr) abort();
    hr->rc = 1;
    hr->len = r->len;
    hr->used = r->len; /* compact tombstones during durable promotion! */
    hr->cap = r->cap;
    hr->flags = 0;
    hr->entries = (SsRecEntry*)calloc(r->cap, sizeof(SsRecEntry));
    uint32_t mask = r->cap - 1u;
    for (uint32_t i = 0; i < r->cap; i++) {
      if (r->entries[i].state == 1) {
        uint32_t slot = r->entries[i].hash & mask;
        while (hr->entries[slot].state == 1) slot = (slot + 1u) & mask;
        hr->entries[slot].key = ss_as_str(ss_promote(h, ss_tag_ptr(SS_TAG_STR, r->entries[i].key)));
        hr->entries[slot].val = ss_promote(h, r->entries[i].val);
        hr->entries[slot].hash = r->entries[i].hash;
        hr->entries[slot].state = 1;
      }
    }
    return ss_tag_ptr(SS_TAG_REC, hr);
  }
  if (ss_is_struct_v(v)) {
    SsStruct* st = ss_as_struct(v);
    if (!(st->flags & SS_STR_ARENA)) { st->rc++; return v; }
    uint32_t nf = st->desc->nfields;
    SsStruct* hs = (SsStruct*)malloc(sizeof(SsStruct) + sizeof(SsVal) * (size_t)nf);
    if (!hs) abort();
    hs->rc = 1;
    hs->flags = 0;
    hs->desc = st->desc;
    for (uint32_t i = 0; i < nf; i++) hs->fields[i] = ss_promote(h, st->fields[i]);
    return ss_tag_ptr(SS_TAG_STRUCT, hs);
  }
  if (ss_is_tbuf_v(v)) {
    SsTypedBuf* tb = ss_as_tbuf(v);
    if (!(tb->flags & SS_STR_ARENA)) { tb->rc++; return v; }
    SsTypedBuf* ht = (SsTypedBuf*)malloc(sizeof(SsTypedBuf));
    if (!ht) abort();
    ht->rc = 1;
    ht->len = tb->len;
    if (tb->flags & SS_TBUF_BITSET) {
      uint32_t nw = (tb->len + 63u) >> 6;
      ht->cap = nw > 0 ? nw : 1u;
      ht->flags = SS_TBUF_BITSET;
      ht->elem_kind = SS_ELEM_U64;
      ht->elem_size = 8;
      ht->_pad = 0;
      ht->data = (uint8_t*)calloc(ht->cap, 8);
      if (nw > 0) memcpy(ht->data, tb->data, (size_t)nw * 8u);
      return ss_tag_ptr(SS_TAG_TBUF, ht);
    }
    ht->cap = tb->len > 8u ? tb->len : 8u;
    ht->flags = 0;
    ht->elem_kind = tb->elem_kind;
    ht->elem_size = tb->elem_size;
    ht->_pad = 0;
    ht->data = (uint8_t*)malloc((size_t)ht->cap * (size_t)ht->elem_size);
    if (!ht->data) abort();
    if (tb->elem_kind == SS_ELEM_VAL) {
      SsVal* dst = (SsVal*)ht->data;
      const SsVal* src = (const SsVal*)tb->data;
      for (uint32_t i = 0; i < tb->len; i++) dst[i] = ss_promote(h, src[i]);
    } else if (tb->len > 0) {
      memcpy(ht->data, tb->data, (size_t)tb->len * (size_t)tb->elem_size);
    }
    return ss_tag_ptr(SS_TAG_TBUF, ht);
  }
  return v;
}

void ss_store_durable(SsRtHeader* h, SsVal* slot, SsVal v) {
  SsVal old = *slot;
  if (old == v) return;
  SsVal promoted = ss_promote(h, v);
  *slot = promoted;
  ss_defer_push(h, old);
}

/* O(1) in-place CoW mutation for durable `rec = rec.set(k, v)` when uniquely owned (rc == 1)! */
void ss_rec_set_durable(SsRtHeader* h, SsVal* slot, SsVal kv, SsVal val) {
  SsVal cur = *slot;
  if (ss_is_rec_v(cur) && (ss_as_rec(cur)->flags & SS_REC_MAP)) {
    extern void ss_map_cow_durable(SsRtHeader* h, SsVal* slot);
    ss_map_cow_durable(h, slot);
    ss_map_set_fwd(h, *slot, kv, val);
    return;
  }
  SsStr* key = ss_val_to_sstr(h, kv);
  if (is_proto_key(key->ptr, key->len)) return;
  if (__builtin_expect(ss_is_rec_v(cur), 1)) {
    SsRec* r = ss_as_rec(cur);
    if (__builtin_expect(!(r->flags & SS_STR_ARENA) && r->rc == 1, 1)) {
      if (__builtin_expect((r->flags & SS_REC_FLAT) != 0, 0)) {
        ss_rec_rehash(h, r, 8u);
      }
      if ((r->used + 1u) * 10u >= r->cap * 7u) {
        uint32_t ncap = (r->len * 2u >= r->cap) ? r->cap * 2u : r->cap;
        ss_rec_rehash(h, r, ncap);
      }
      uint32_t kh = ss_str_hash(key);
      uint32_t mask = r->cap - 1u;
      uint32_t idx = kh & mask;
      int32_t tomb = -1;
      while (true) {
        SsRecEntry* e = &r->entries[idx];
        if (e->state == 0) {
          uint32_t dst = tomb >= 0 ? (uint32_t)tomb : idx;
          r->entries[dst].key = ss_as_str(ss_promote(h, ss_tag_ptr(SS_TAG_STR, key)));
          r->entries[dst].val = ss_promote(h, val);
          r->entries[dst].hash = kh;
          r->entries[dst].state = 1;
          r->len++;
          if (tomb < 0) r->used++;
          return;
        }
        if (e->state == 2) {
          if (tomb < 0) tomb = (int32_t)idx;
        } else if (e->hash == kh && ss_str_eq(e->key, key)) {
          SsVal old_val = e->val;
          e->val = ss_promote(h, val);
          ss_defer_push(h, old_val);
          return;
        }
        idx = (idx + 1u) & mask;
      }
    }
  }
  ss_store_durable(h, slot, ss_rec_set_dyn(h, cur, kv, val));
}

/* O(1) in-place CoW mutation for durable `rec = rec.del(k)` when uniquely owned (rc == 1)! */
void ss_rec_del_durable(SsRtHeader* h, SsVal* slot, SsVal kv) {
  SsVal cur = *slot;
  if (ss_is_rec_v(cur) && (ss_as_rec(cur)->flags & SS_REC_MAP)) {
    extern void ss_map_cow_durable(SsRtHeader* h, SsVal* slot);
    ss_map_cow_durable(h, slot);
    ss_map_del_fwd(h, *slot, kv);
    return;
  }
  SsStr* key = ss_val_to_sstr(h, kv);
  if (__builtin_expect(ss_is_rec_v(cur), 1)) {
    SsRec* r = ss_as_rec(cur);
    if (__builtin_expect(!(r->flags & SS_STR_ARENA) && r->rc == 1, 1)) {
      if (__builtin_expect((r->flags & SS_REC_FLAT) != 0, 0)) {
        ss_rec_rehash(h, r, 8u);
      }
      SsRecEntry* e = ss_rec_find(r, key->ptr, key->len, ss_str_hash(key));
      if (e) {
        ss_defer_push(h, ss_tag_ptr(SS_TAG_STR, e->key));
        ss_defer_push(h, e->val);
        e->state = 2;
        r->len--;
      }
      return;
    }
  }
  ss_store_durable(h, slot, ss_rec_del_dyn(h, cur, kv));
}

/* O(1) amortized in-place append for durable `list = [...list, item]` when rc == 1! */
void ss_list_append_durable(SsRtHeader* h, SsVal* slot, SsVal item) {
  SsVal cur = *slot;
  if (__builtin_expect(ss_is_list_v(cur), 1)) {
    SsList* l = ss_as_list(cur);
    if (__builtin_expect(!(l->flags & SS_STR_ARENA) && l->rc == 1, 1)) {
      ss_list_push(h, cur, item);
      return;
    }
  }
  SsVal out = ss_list_new(h);
  ss_list_extend(h, out, cur);
  ss_list_push(h, out, item);
  ss_store_durable(h, slot, out);
}

/* Zero-malloc in-place pop-front for durable `list = list.slice(1)` when rc == 1! */
void ss_list_slice1_durable(SsRtHeader* h, SsVal* slot) {
  SsVal cur = *slot;
  if (__builtin_expect(ss_is_list_v(cur), 1)) {
    SsList* l = ss_as_list(cur);
    if (__builtin_expect(!(l->flags & SS_STR_ARENA) && l->rc == 1, 1)) {
      if (l->len > 0) {
        ss_defer_push(h, l->items[0]);
        l->len--;
        if (l->len > 0) memmove(l->items, l->items + 1, sizeof(SsVal) * l->len);
      }
      return;
    }
  }
  ss_store_durable(h, slot, ss_list_slice(h, cur, 1));
}

void ss_list_shift_push_durable(SsRtHeader* h, SsVal* slot, SsVal item) {
  SsVal cur = *slot;
  if (__builtin_expect(ss_is_list_v(cur), 1)) {
    SsList* l = ss_as_list(cur);
    if (__builtin_expect(!(l->flags & SS_STR_ARENA) && l->rc == 1 && l->len > 0, 1)) {
      ss_defer_push(h, l->items[0]);
      if (l->len > 1) memmove(l->items, l->items + 1, sizeof(SsVal) * (l->len - 1u));
      l->items[l->len - 1u] = ss_promote(h, item);
      return;
    }
  }
  SsVal sl = ss_list_slice(h, cur, 1);
  ss_list_push(h, sl, item);
  ss_store_durable(h, slot, sl);
}

static bool ss_val_eq(SsVal a, SsVal b);

/* Zero-malloc in-place filter for durable `list = list | where(. != target)` when rc == 1! */
void ss_list_remove_eq_durable(SsRtHeader* h, SsVal* slot, SsVal target) {
  SsVal cur = *slot;
  if (__builtin_expect(ss_is_list_v(cur), 1)) {
    SsList* l = ss_as_list(cur);
    if (__builtin_expect(!(l->flags & SS_STR_ARENA) && l->rc == 1, 1)) {
      uint32_t w = 0;
      for (uint32_t i = 0; i < l->len; i++) {
        if (ss_val_eq(l->items[i], target)) {
          ss_defer_push(h, l->items[i]);
        } else {
          if (w != i) l->items[w] = l->items[i];
          w++;
        }
      }
      l->len = w;
      return;
    }
  }
  SsVal out = ss_list_new(h);
  if (ss_is_list_v(cur)) {
    SsList* l = ss_as_list(cur);
    for (uint32_t i = 0; i < l->len; i++) {
      if (!ss_val_eq(l->items[i], target)) ss_list_push(h, out, l->items[i]);
    }
  }
  ss_store_durable(h, slot, out);
}

/* Zero-malloc in-place move-to-back for durable `list = [...(list | where(. != target)), target]` when rc == 1! */
void ss_list_move_back_durable(SsRtHeader* h, SsVal* slot, SsVal target) {
  ss_list_remove_eq_durable(h, slot, target);
  ss_list_append_durable(h, slot, target);
}

/* ===================== Operators & Builtins ===================== */

int32_t ss_val_len(SsVal v) {
  if (ss_is_str(v)) return (int32_t)ss_as_str(v)->len;
  if (ss_is_list_v(v)) return (int32_t)ss_as_list(v)->len;
  if (ss_is_tbuf_v(v)) return (int32_t)ss_as_tbuf(v)->len;
  if (ss_is_cursor_v(v)) return (int32_t)ss_as_cursor(v)->len;
  if (ss_is_rec_v(v)) return (int32_t)ss_as_rec(v)->len;
  if (ss_is_struct_v(v)) return (int32_t)ss_as_struct(v)->desc->nfields;
  return 0;
}

static bool ss_val_eq(SsVal a, SsVal b) {
  if (a == b) {
    if (ss_is_num(a)) {
      double da;
      memcpy(&da, &a, sizeof(da));
      return !isnan(da);
    }
    return true;
  }
  if (ss_is_str(a) && ss_is_str(b)) return ss_str_eq(ss_as_str(a), ss_as_str(b));
  if (ss_is_num(a) && ss_is_num(b)) {
    double da, db;
    memcpy(&da, &a, sizeof(da));
    memcpy(&db, &b, sizeof(db));
    return da == db;
  }
  if (ss_is_struct_v(a) && ss_is_struct_v(b)) {
    SsStruct* sa = ss_as_struct(a);
    SsStruct* sb = ss_as_struct(b);
    if (sa->desc != sb->desc) return false;
    for (uint32_t i = 0; i < sa->desc->nfields; i++) {
      if (!ss_val_eq(sa->fields[i], sb->fields[i])) return false;
    }
    return true;
  }
  return false;
}

int32_t ss_val_eq_i32(SsVal a, SsVal b) {
  return ss_val_eq(a, b) ? 1 : 0;
}

int32_t ss_val_has(SsRtHeader* h, SsVal obj, SsVal key) {
  if (ss_is_list_v(obj)) {
    SsList* l = ss_as_list(obj);
    for (uint32_t i = 0; i < l->len; i++) {
      if (ss_val_eq(l->items[i], key)) return 1;
    }
    return 0;
  }
  if (ss_is_struct_v(obj)) {
    SsStr* ks = ss_val_to_sstr(h, key);
    return ss_struct_find_slot_sstr(ss_as_struct(obj)->desc, ks) >= 0 ? 1 : 0;
  }
  if (ss_is_rec_v(obj)) {
    if (ss_as_rec(obj)->flags & SS_REC_MAP) return ss_map_has_fwd(h, obj, key);
    SsStr* ks = ss_val_to_sstr(h, key);
    return ss_rec_find(ss_as_rec(obj), ks->ptr, ks->len, ss_str_hash(ks)) != NULL ? 1 : 0;
  }
  return ss_str_index_of(h, obj, key, 0) >= 0 ? 1 : 0;
}

static inline int ss_str_cmp_raw(const SsStr* sa, const SsStr* sb) {
  uint32_t m = sa->len < sb->len ? sa->len : sb->len;
  int c = m ? memcmp(sa->ptr, sb->ptr, m) : 0;
  if (c != 0) return c;
  return (sa->len > sb->len) - (sa->len < sb->len);
}

SsVal ss_bin_op(SsRtHeader* h, int32_t op, SsVal a, SsVal b) {
  switch (op) {
    case 1: /* + */
      if (ss_is_list_v(a) && ss_is_list_v(b)) {
        SsVal out = ss_list_new(h);
        ss_list_extend(h, out, a);
        ss_list_extend(h, out, b);
        return out;
      }
      if (ss_is_str(a) || ss_is_str(b)) return ss_str_concat(h, a, b);
      return ss_box_f64(ss_unbox_f64(a) + ss_unbox_f64(b));
    case 2: return ss_box_f64(ss_unbox_f64(a) - ss_unbox_f64(b));
    case 3: return ss_box_f64(ss_unbox_f64(a) * ss_unbox_f64(b));
    case 4: return ss_box_f64(ss_unbox_f64(a) / ss_unbox_f64(b));
    case 5: return ss_box_f64(fmod(ss_unbox_f64(a), ss_unbox_f64(b)));
    case 6: return ss_val_eq(a, b) ? SS_TRUE : SS_FALSE;
    case 7: return ss_val_eq(a, b) ? SS_FALSE : SS_TRUE;
    case 8: /* < */
      if (ss_is_str(a) && ss_is_str(b)) return ss_str_cmp_raw(ss_as_str(a), ss_as_str(b)) < 0 ? SS_TRUE : SS_FALSE;
      return (ss_unbox_f64(a) < ss_unbox_f64(b)) ? SS_TRUE : SS_FALSE;
    case 9: /* <= */
      if (ss_is_str(a) && ss_is_str(b)) return ss_str_cmp_raw(ss_as_str(a), ss_as_str(b)) <= 0 ? SS_TRUE : SS_FALSE;
      return (ss_unbox_f64(a) <= ss_unbox_f64(b)) ? SS_TRUE : SS_FALSE;
    case 10: /* > */
      if (ss_is_str(a) && ss_is_str(b)) return ss_str_cmp_raw(ss_as_str(a), ss_as_str(b)) > 0 ? SS_TRUE : SS_FALSE;
      return (ss_unbox_f64(a) > ss_unbox_f64(b)) ? SS_TRUE : SS_FALSE;
    case 11: /* >= */
      if (ss_is_str(a) && ss_is_str(b)) return ss_str_cmp_raw(ss_as_str(a), ss_as_str(b)) >= 0 ? SS_TRUE : SS_FALSE;
      return (ss_unbox_f64(a) >= ss_unbox_f64(b)) ? SS_TRUE : SS_FALSE;
    case 12: return ss_is_truthy(a) ? b : a;
    case 13: return ss_is_truthy(a) ? a : b;
    case 14: return !ss_is_null(a) ? a : b;
    default: return SS_NULL;
  }
}

SsVal ss_un_op(SsRtHeader* h, int32_t op, SsVal a) {
  (void)h;
  if (op == 1) return ss_is_truthy(a) ? SS_FALSE : SS_TRUE;
  if (op == 2) return ss_box_f64(-ss_unbox_f64(a));
  return SS_NULL;
}

int32_t ss_in_range(SsVal v, double start, double end, int32_t inclusive) {
  if (!ss_is_num(v)) return 0;
  double d = ss_unbox_f64(v);
  return (d >= start && (inclusive ? d <= end : d < end)) ? 1 : 0;
}

SsVal ss_range_new(SsRtHeader* h, SsVal start_v, SsVal end_v, int32_t inclusive) {
  int32_t s = ss_unbox_i32(start_v);
  int32_t e = ss_unbox_i32(end_v);
  int32_t lim = inclusive ? e : e - 1;
  SsVal out = ss_list_new(h);
  for (int32_t i = s; i <= lim; i++) ss_list_push(h, out, ss_box_f64((double)i));
  return out;
}

/* ===================== Machine Control & Math ===================== */

SsVal ss_event_arg(SsRtHeader* h, uint32_t idx) {
  return idx < h->event_argc ? h->event_args[idx] : SS_NULL;
}

static inline SsEmit* ss_emit_slot(SsRtHeader* h, const char* port, uint32_t port_len, uint32_t argc) {
  if (__builtin_expect(h->emits.len >= h->emits.cap, 0)) {
    uint32_t ncap = h->emits.cap ? h->emits.cap * 2u : 8u;
    h->emits.items = (SsEmit*)realloc(h->emits.items, sizeof(SsEmit) * ncap);
    h->emits.cap = ncap;
  }
  SsEmit* em = &h->emits.items[h->emits.len++];
  em->port = port;
  em->port_len = port_len;
  em->argc = argc;
  return em;
}

void ss_emit0(SsRtHeader* h, const char* port, uint32_t port_len) {
  (void)ss_emit_slot(h, port, port_len, 0);
}

void ss_emit1(SsRtHeader* h, const char* port, uint32_t port_len, SsVal a0) {
  SsEmit* em = ss_emit_slot(h, port, port_len, 1);
  em->args[0] = a0;
}

void ss_emit2(SsRtHeader* h, const char* port, uint32_t port_len, SsVal a0, SsVal a1) {
  SsEmit* em = ss_emit_slot(h, port, port_len, 2);
  em->args[0] = a0;
  em->args[1] = a1;
}

void ss_emit3(SsRtHeader* h, const char* port, uint32_t port_len, SsVal a0, SsVal a1, SsVal a2) {
  SsEmit* em = ss_emit_slot(h, port, port_len, 3);
  em->args[0] = a0;
  em->args[1] = a1;
  em->args[2] = a2;
}

void ss_emit_event(SsRtHeader* h, const char* port, uint32_t port_len, SsVal args_list) {
  uint32_t n = 0;
  SsList* l = ss_is_list_v(args_list) ? ss_as_list(args_list) : NULL;
  if (l) n = l->len < 8u ? l->len : 8u;
  SsEmit* em = ss_emit_slot(h, port, port_len, n);
  for (uint32_t i = 0; i < n; i++) em->args[i] = l->items[i];
}

void ss_transition(SsRtHeader* h, int32_t target_id, SsVal args_list) {
  h->pending_target_id = target_id;
  h->pending_args = args_list;
}

void ss_finish(SsRtHeader* h, int32_t final_id, SsVal result) {
  h->state_id = final_id;
  h->done = 1;
  h->output = ss_promote(h, result);
}

SsVal ss_math_call(SsRtHeader* h, const char* fn, uint32_t fn_len, SsVal args_list) {
  (void)h;
  SsList* args = ss_is_list_v(args_list) ? ss_as_list(args_list) : NULL;
  uint32_t n = args ? args->len : 0;
  double a0 = n > 0 ? ss_unbox_f64(args->items[0]) : 0.0;
  double a1 = n > 1 ? ss_unbox_f64(args->items[1]) : 0.0;
  if (fn_len == 3 && memcmp(fn, "abs", 3) == 0) return ss_box_f64(fabs(a0));
  if (fn_len == 5 && memcmp(fn, "floor", 5) == 0) return ss_box_f64(floor(a0));
  if (fn_len == 4 && memcmp(fn, "ceil", 4) == 0) return ss_box_f64(ceil(a0));
  if (fn_len == 5 && memcmp(fn, "round", 5) == 0) return ss_box_f64(floor(a0 + 0.5));
  if (fn_len == 3 && memcmp(fn, "pow", 3) == 0) return ss_box_f64(pow(a0, a1));
  if (fn_len == 3 && memcmp(fn, "min", 3) == 0) {
    double m = a0;
    for (uint32_t i = 1; i < n; i++) {
      double x = ss_unbox_f64(args->items[i]);
      if (x < m) m = x;
    }
    return ss_box_f64(m);
  }
  if (fn_len == 3 && memcmp(fn, "max", 3) == 0) {
    double m = a0;
    for (uint32_t i = 1; i < n; i++) {
      double x = ss_unbox_f64(args->items[i]);
      if (x > m) m = x;
    }
    return ss_box_f64(m);
  }
  if (fn_len == 4 && memcmp(fn, "imul", 4) == 0) {
    uint32_t ua = (uint32_t)(int64_t)a0, ub = (uint32_t)(int64_t)a1;
    return ss_box_f64((double)(uint32_t)(ua * ub));
  }
  if (fn_len == 4 && memcmp(fn, "uadd", 4) == 0) {
    uint32_t ua = (uint32_t)(int64_t)a0, ub = (uint32_t)(int64_t)a1;
    return ss_box_f64((double)(uint32_t)(ua + ub));
  }
  if (fn_len == 4 && memcmp(fn, "rotl", 4) == 0) {
    uint32_t ux = (uint32_t)(int64_t)a0, r = ((uint32_t)(int64_t)a1) & 31u;
    return ss_box_f64((double)(r ? ((ux << r) | (ux >> (32u - r))) : ux));
  }
  return SS_NULL;
}

/* v0.5 Zero-Underscore String Dot-Namespace & str.builder() Primitives */
int32_t ss_str_is_blank(SsRtHeader* h, SsVal sv) {
  SsStr* s = ss_val_to_sstr(h, sv);
  for (uint32_t i = 0; i < s->len; i++) {
    unsigned char c = (unsigned char)s->ptr[i];
    if (c != ' ' && c != '\t' && c != '\n' && c != '\r') return 0;
  }
  return 1;
}

int32_t ss_str_is_ascii(SsRtHeader* h, SsVal sv) {
  SsStr* s = ss_val_to_sstr(h, sv);
  uint32_t i = 0, n = s->len;
  const char* p = s->ptr;
#if defined(__wasm_simd128__)
  for (; i + 16 <= n; i += 16) {
    if (wasm_i8x16_bitmask(wasm_v128_load(p + i)) != 0) return 0;
  }
#endif
  for (; i < n; i++) {
    if ((unsigned char)p[i] > 127u) return 0;
  }
  return 1;
}

int32_t ss_str_eq_nocase(SsRtHeader* h, SsVal av, SsVal bv) {
  SsStr* a = ss_val_to_sstr(h, av);
  SsStr* b = ss_val_to_sstr(h, bv);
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

int32_t ss_str_find_last(SsRtHeader* h, SsVal sv, SsVal sub_v) {
  if (ss_is_tbuf_v(sv)) return ss_bytes_find_last(h, sv, (int32_t)ss_unbox_f64(sub_v));
  SsStr* s = ss_val_to_sstr(h, sv);
  SsStr* sub = ss_val_to_sstr(h, sub_v);
  if (sub->len == 0) return (int32_t)s->len;
  if (sub->len > s->len) return -1;
  for (int32_t i = (int32_t)(s->len - sub->len); i >= 0; i--) {
    if (memcmp(s->ptr + i, sub->ptr, sub->len) == 0) return i;
  }
  return -1;
}

SsVal ss_str_trim_start(SsRtHeader* h, SsVal sv) {
  SsStr* s = ss_val_to_sstr(h, sv);
  uint32_t start = 0;
  while (start < s->len && is_ws((uint8_t)s->ptr[start])) start++;
  if (start == 0) return ss_tag_ptr(SS_TAG_STR, s);
  if (__builtin_expect((s->flags & SS_STR_BUILDER) != 0, 0)) s->rc++;
  return ss_tag_ptr(SS_TAG_STR, ss_str_alloc_arena(h, s->ptr + start, s->len - start, s->flags & SS_STR_ASCII));
}

SsVal ss_str_trim_end(SsRtHeader* h, SsVal sv) {
  SsStr* s = ss_val_to_sstr(h, sv);
  uint32_t end = s->len;
  while (end > 0 && is_ws((uint8_t)s->ptr[end - 1])) end--;
  if (end == s->len) return ss_tag_ptr(SS_TAG_STR, s);
  if (__builtin_expect((s->flags & SS_STR_BUILDER) != 0, 0)) s->rc++;
  return ss_tag_ptr(SS_TAG_STR, ss_str_alloc_arena(h, s->ptr, end, s->flags & SS_STR_ASCII));
}

SsVal ss_str_strip_prefix(SsRtHeader* h, SsVal sv, SsVal pre_v) {
  SsStr* s = ss_val_to_sstr(h, sv);
  SsStr* pre = ss_val_to_sstr(h, pre_v);
  if (pre->len > s->len || memcmp(s->ptr, pre->ptr, pre->len) != 0) return SS_NULL;
  if (__builtin_expect((s->flags & SS_STR_BUILDER) != 0, 0)) s->rc++;
  return ss_tag_ptr(SS_TAG_STR, ss_str_alloc_arena(h, s->ptr + pre->len, s->len - pre->len, s->flags & SS_STR_ASCII));
}

SsVal ss_str_strip_suffix(SsRtHeader* h, SsVal sv, SsVal suf_v) {
  SsStr* s = ss_val_to_sstr(h, sv);
  SsStr* suf = ss_val_to_sstr(h, suf_v);
  if (suf->len > s->len || memcmp(s->ptr + (s->len - suf->len), suf->ptr, suf->len) != 0) return SS_NULL;
  if (__builtin_expect((s->flags & SS_STR_BUILDER) != 0, 0)) s->rc++;
  return ss_tag_ptr(SS_TAG_STR, ss_str_alloc_arena(h, s->ptr, s->len - suf->len, s->flags & SS_STR_ASCII));
}

SsVal ss_str_lines(SsRtHeader* h, SsVal sv) {
  SsStr* s = ss_val_to_sstr(h, sv);
  SsVal out = ss_list_new(h);
  if (s->len == 0) return out;
  uint32_t pos = 0;
  uint32_t ascii = s->flags & SS_STR_ASCII;
  while (pos <= s->len) {
    const char* nl = pos < s->len ? (const char*)memchr(s->ptr + pos, '\n', s->len - pos) : NULL;
    uint32_t end = nl ? (uint32_t)(nl - s->ptr) : s->len;
    uint32_t line_end = (end > pos && s->ptr[end - 1] == '\r') ? end - 1u : end;
    ss_list_push(h, out, ss_tag_ptr(SS_TAG_STR, ss_str_alloc_arena(h, s->ptr + pos, line_end - pos, ascii)));
    if (!nl) break;
    pos = end + 1u;
    if (pos == s->len) break;
  }
  return out;
}

SsVal ss_str_chars(SsRtHeader* h, SsVal sv) {
  SsStr* s = ss_val_to_sstr(h, sv);
  SsVal out = ss_list_new(h);
  uint32_t ascii = s->flags & SS_STR_ASCII;
  for (uint32_t i = 0; i < s->len; i++) {
    ss_list_push(h, out, ss_tag_ptr(SS_TAG_STR, ss_str_alloc_arena(h, s->ptr + i, 1, ascii)));
  }
  return out;
}

SsVal ss_str_parse_i64(SsRtHeader* h, SsVal sv) {
  SsStr* s = ss_val_to_sstr(h, sv);
  if (s->len == 0) return SS_NULL;
  uint32_t i = 0;
  int neg = 0;
  if (s->ptr[0] == '-') { neg = 1; i = 1; }
  else if (s->ptr[0] == '+') { i = 1; }
  if (i >= s->len) return SS_NULL;
  int64_t acc = 0;
  for (; i < s->len; i++) {
    unsigned char c = (unsigned char)s->ptr[i];
    if (c < '0' || c > '9') return SS_NULL;
    acc = acc * 10 + (int64_t)(c - '0');
  }
  return ss_box_f64((double)(neg ? -acc : acc));
}

SsVal ss_str_parse_u64(SsRtHeader* h, SsVal sv) {
  SsStr* s = ss_val_to_sstr(h, sv);
  if (s->len == 0) return SS_NULL;
  uint64_t acc = 0;
  for (uint32_t i = 0; i < s->len; i++) {
    unsigned char c = (unsigned char)s->ptr[i];
    if (c < '0' || c > '9') return SS_NULL;
    acc = acc * 10u + (uint64_t)(c - '0');
  }
  return ss_box_f64((double)acc);
}

SsVal ss_str_parse_f64(SsRtHeader* h, SsVal sv) {
  SsStr* s = ss_val_to_sstr(h, sv);
  if (s->len == 0 || s->len > 127) return SS_NULL;
  char tmp[128];
  memcpy(tmp, s->ptr, s->len);
  tmp[s->len] = '\0';
  if ((unsigned char)tmp[0] <= ' ') return SS_NULL;
  char* endp = NULL;
  double v = strtod(tmp, &endp);
  if (endp != tmp + s->len || !isfinite(v)) return SS_NULL;
  return ss_box_f64(v);
}

SsVal ss_str_parse_hex(SsRtHeader* h, SsVal sv) {
  SsStr* s = ss_val_to_sstr(h, sv);
  if (s->len == 0) return SS_NULL;
  uint32_t i = 0;
  if (s->len >= 2 && s->ptr[0] == '0' && (s->ptr[1] == 'x' || s->ptr[1] == 'X')) i = 2;
  if (i >= s->len) return SS_NULL;
  uint64_t acc = 0;
  for (; i < s->len; i++) {
    unsigned char c = (unsigned char)s->ptr[i];
    uint64_t d;
    if (c >= '0' && c <= '9') d = (uint64_t)(c - '0');
    else if (c >= 'a' && c <= 'f') d = (uint64_t)(c - 'a' + 10);
    else if (c >= 'A' && c <= 'F') d = (uint64_t)(c - 'A' + 10);
    else return SS_NULL;
    acc = (acc << 4) | d;
  }
  return ss_box_f64((double)acc);
}

SsVal ss_str_builder_new(SsRtHeader* h) {
  SsVal b = ss_list_new(h);
  ss_as_list(b)->flags |= SS_STR_BUILDER;
  ss_list_push(h, b, ss_str_lit(h, "", 0));
  return b;
}

SsVal ss_str_builder_push(SsRtHeader* h, SsVal b, SsVal sv) {
  if (!ss_is_list_v(b)) return b;
  SsList* l = ss_as_list(b);
  if (l->len == 0) ss_list_push(h, b, ss_str_lit(h, "", 0));
  l->items[0] = ss_str_append_local(h, l->items[0], sv);
  return b;
}

SsVal ss_str_builder_push_byte(SsRtHeader* h, SsVal b, int32_t ch) {
  char c = (char)(ch & 0xFF);
  return ss_str_builder_push(h, b, ss_str_lit(h, &c, 1));
}

SsVal ss_str_builder_push_int(SsRtHeader* h, SsVal b, double v) {
  char tmp[32];
  int len = snprintf(tmp, sizeof(tmp), "%lld", (long long)(int64_t)v);
  if (len < 0) len = 0;
  return ss_str_builder_push(h, b, ss_str_lit(h, tmp, (uint32_t)len));
}

SsVal ss_str_builder_push_hex(SsRtHeader* h, SsVal b, double v) {
  char tmp[32];
  int len = snprintf(tmp, sizeof(tmp), "%llx", (unsigned long long)(uint64_t)(int64_t)v);
  if (len < 0) len = 0;
  return ss_str_builder_push(h, b, ss_str_lit(h, tmp, (uint32_t)len));
}

SsVal ss_str_builder_str(SsRtHeader* h, SsVal b) {
  if (!ss_is_list_v(b)) return ss_to_str(h, b);
  SsList* l = ss_as_list(b);
  return l->len > 0 ? l->items[0] : ss_str_lit(h, "", 0);
}

static int ss_s2_method_call(SsRtHeader* h, const char* fn, uint32_t fn_len, SsVal target, SsList* args, SsVal* out);

SsVal ss_method_call(SsRtHeader* h, const char* fn, uint32_t fn_len, SsVal target, SsVal args_list) {
  SsList* args = ss_is_list_v(args_list) ? ss_as_list(args_list) : NULL;
  SsVal s2_out = SS_NULL;
  if (ss_s2_method_call(h, fn, fn_len, target, args, &s2_out)) return s2_out;
  uint32_t n = args ? args->len : 0;
  SsVal a0 = n > 0 ? args->items[0] : SS_NULL;
  SsVal a1 = n > 1 ? args->items[1] : SS_NULL;

  if (fn_len == 5 && memcmp(fn, "lower", 5) == 0) return ss_str_lower(h, target);
  if (fn_len == 5 && memcmp(fn, "upper", 5) == 0) return ss_str_upper(h, target);
  if (fn_len == 7 && memcmp(fn, "replace", 7) == 0) return ss_str_replace(h, target, a0, a1);
  if (fn_len == 6 && memcmp(fn, "before", 6) == 0) return ss_str_before(h, target, a0);
  if (fn_len == 5 && memcmp(fn, "after", 5) == 0) return ss_str_after(h, target, a0);
  if (fn_len == 9 && memcmp(fn, "uriEncode", 9) == 0) return ss_str_uri_encode(h, target);
  if (fn_len == 9 && memcmp(fn, "uriDecode", 9) == 0) return ss_str_uri_decode(h, target);
  if (fn_len == 5 && memcmp(fn, "isInt", 5) == 0) return ss_str_is_int(h, target) ? SS_TRUE : SS_FALSE;
  if (fn_len == 4 && memcmp(fn, "join", 4) == 0) return ss_list_join(h, target, a0);
  if (fn_len == 7 && memcmp(fn, "reverse", 7) == 0) return ss_list_reverse(h, target);
  if (fn_len == 4 && memcmp(fn, "keys", 4) == 0) return ss_rec_keys(h, target);
  if (fn_len == 6 && memcmp(fn, "values", 6) == 0) return ss_rec_values(h, target);
  if (fn_len == 7 && memcmp(fn, "entries", 7) == 0) return ss_rec_entries(h, target);
  if (fn_len == 7 && memcmp(fn, "matches", 7) == 0) return ss_str_matches(h, target, a0) ? SS_TRUE : SS_FALSE;
  if (fn_len == 4 && memcmp(fn, "take", 4) == 0) {
    int32_t k = n > 0 ? ss_unbox_i32(a0) : 10;
    return ss_str_slice3(h, target, 0, k);
  }
  if (fn_len == 4 && memcmp(fn, "drop", 4) == 0) {
    int32_t k = n > 0 ? ss_unbox_i32(a0) : 0;
    return ss_str_slice2(h, target, k);
  }
  if (fn_len == 3 && memcmp(fn, "sum", 3) == 0 && ss_is_list_v(target)) {
    SsList* l = ss_as_list(target);
    double tot = 0.0;
    SsStr* fld = n > 0 ? ss_val_to_sstr(h, a0) : NULL;
    for (uint32_t i = 0; i < l->len; i++) {
      SsVal it = fld ? ss_get_prop_lit(h, l->items[i], fld->ptr, fld->len) : l->items[i];
      double d = ss_unbox_f64(it);
      if (isfinite(d)) tot += d;
    }
    return ss_box_f64(tot);
  }
  if (fn_len == 3 && memcmp(fn, "min", 3) == 0 && ss_is_list_v(target)) {
    SsList* l = ss_as_list(target);
    if (l->len == 0) return SS_NULL;
    SsVal best = l->items[0];
    for (uint32_t i = 1; i < l->len; i++) {
      if (ss_unbox_f64(l->items[i]) < ss_unbox_f64(best)) best = l->items[i];
    }
    return best;
  }
  if (fn_len == 3 && memcmp(fn, "max", 3) == 0 && ss_is_list_v(target)) {
    SsList* l = ss_as_list(target);
    if (l->len == 0) return SS_NULL;
    SsVal best = l->items[0];
    for (uint32_t i = 1; i < l->len; i++) {
      if (ss_unbox_f64(l->items[i]) > ss_unbox_f64(best)) best = l->items[i];
    }
    return best;
  }
  if (fn_len == 4 && memcmp(fn, "uniq", 4) == 0 && ss_is_list_v(target)) {
    SsList* l = ss_as_list(target);
    SsVal out = ss_list_new(h);
    for (uint32_t i = 0; i < l->len; i++) {
      if (!ss_val_has(h, out, l->items[i])) ss_list_push(h, out, l->items[i]);
    }
    return out;
  }
  if (fn_len == 4 && memcmp(fn, "flat", 4) == 0 && ss_is_list_v(target)) {
    SsList* l = ss_as_list(target);
    SsVal out = ss_list_new(h);
    for (uint32_t i = 0; i < l->len; i++) {
      if (ss_is_list_v(l->items[i])) ss_list_extend(h, out, l->items[i]);
      else ss_list_push(h, out, l->items[i]);
    }
    return out;
  }
  if (fn_len == 5 && memcmp(fn, "lines", 5) == 0) {
    SsVal norm = ss_str_replace(h, target, ss_str_lit(h, "\r\n", 2), ss_str_lit(h, "\n", 1));
    SsVal parts = ss_str_split(h, norm, ss_str_lit(h, "\n", 1));
    SsList* l = ss_as_list(parts);
    if (l->len > 0 && ss_val_len(l->items[l->len - 1]) == 0) l->len--;
    return parts;
  }
  if (fn_len == 6 && memcmp(fn, "select", 6) == 0) {
    if (ss_is_list_v(target)) {
      SsList* l = ss_as_list(target);
      SsVal out = ss_list_new(h);
      for (uint32_t i = 0; i < l->len; i++) {
        SsVal item = l->items[i];
        if (!ss_is_rec_v(item) && !ss_is_struct_v(item)) { ss_list_push(h, out, item); continue; }
        SsVal proj = ss_rec_new(h);
        for (uint32_t j = 0; j < n; j++) {
          SsStr* fk = ss_val_to_sstr(h, args->items[j]);
          if (ss_has_prop_lit(item, fk->ptr, fk->len)) {
            ss_rec_set_lit(h, proj, fk->ptr, fk->len, ss_get_prop_lit(h, item, fk->ptr, fk->len));
          }
        }
        ss_list_push(h, out, proj);
      }
      return out;
    }
  }
  if (fn_len == 4 && memcmp(fn, "trim", 4) == 0) return ss_str_trim(h, target);
  if (fn_len == 5 && memcmp(fn, "split", 5) == 0) return ss_str_split(h, target, a0);
  if (fn_len == 5 && memcmp(fn, "lines", 5) == 0) return ss_str_lines(h, target);
  if (fn_len == 5 && memcmp(fn, "chars", 5) == 0) return ss_str_chars(h, target);
  if (fn_len == 3 && memcmp(fn, "len", 3) == 0) return ss_box_f64((double)ss_val_len(target));
  if (fn_len == 3 && memcmp(fn, "has", 3) == 0) return ss_val_has(h, target, a0) ? SS_TRUE : SS_FALSE;
  if (fn_len == 3 && memcmp(fn, "int", 3) == 0) return ss_box_f64(ss_to_int(target));
  if (fn_len == 5 && memcmp(fn, "float", 5) == 0) return ss_box_f64(ss_unbox_f64(target));
  if (fn_len == 4 && memcmp(fn, "bool", 4) == 0) return ss_is_truthy(target) ? SS_TRUE : SS_FALSE;
  if (fn_len == 7 && memcmp(fn, "type_of", 7) == 0) return ss_type_of(target);
  if (fn_len == 3 && memcmp(fn, "str", 3) == 0) return ss_to_str(h, target);
  if (fn_len == 4 && memcmp(fn, "fail", 4) == 0) {
    SsVal r = ss_rec_new(h);
    ss_rec_set_lit(h, r, "ok", 2, SS_FALSE);
    ss_rec_set_lit(h, r, "error", 5, ss_to_str(h, target));
    return r;
  }
  if (fn_len == 2 && memcmp(fn, "ok", 2) == 0) {
    SsVal r = ss_rec_new(h);
    ss_rec_set_lit(h, r, "ok", 2, SS_TRUE);
    ss_rec_set_lit(h, r, "value", 5, target);
    return r;
  }
  return SS_NULL;
}

void ss_val_print(SsVal v) {
  if (ss_is_null(v)) {
    fputs("null", stdout);
  } else if (v == SS_TRUE) {
    fputs("true", stdout);
  } else if (v == SS_FALSE) {
    fputs("false", stdout);
  } else if (ss_is_num(v)) {
    double d;
    memcpy(&d, &v, sizeof(d));
    printf("%.15g", d);
  } else if (ss_is_str(v)) {
    SsStr* s = ss_as_str(v);
    putchar('"');
    fwrite(s->ptr, 1, s->len, stdout);
    putchar('"');
  } else if (ss_is_list_v(v)) {
    SsList* l = ss_as_list(v);
    putchar('[');
    for (uint32_t i = 0; i < l->len; i++) {
      if (i > 0) fputs(", ", stdout);
      ss_val_print(l->items[i]);
    }
    putchar(']');
  } else if (ss_is_rec_v(v)) {
    SsRec* r = ss_as_rec(v);
    putchar('{');
    bool first = true;
    for (uint32_t i = 0; i < r->cap; i++) {
      if (r->entries[i].state == 1) {
        if (!first) fputs(", ", stdout);
        first = false;
        putchar('"');
        fwrite(r->entries[i].key->ptr, 1, r->entries[i].key->len, stdout);
        fputs("\": ", stdout);
        ss_val_print(r->entries[i].val);
      }
    }
    putchar('}');
  }
}

/* ===================== Phase 2: SHA-256, Journal, JSON Decode, Tx, Postpone, Caps ===================== */

static SsRtExtra* ss_extra(SsRtHeader* h) {
  if (__builtin_expect(h->extra == NULL, 0)) {
    h->extra = (SsRtExtra*)calloc(1, sizeof(SsRtExtra));
    if (!h->extra) abort();
    h->extra->rng_state = 0x9e3779b97f4a7c15ULL;
  }
  return h->extra;
}

static inline uint32_t rotr32(uint32_t x, uint32_t n) { return (x >> n) | (x << (32u - n)); }

static void ss_sha256_raw(const uint8_t* data, size_t len, uint8_t out[32]) {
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
  uint32_t H[8] = {
    0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19
  };
  uint64_t bit_len = (uint64_t)len * 8ULL;
  size_t total = ((len + 9u + 63u) / 64u) * 64u;
  uint8_t stack_msg[256];
  uint8_t* msg = total <= sizeof(stack_msg) ? stack_msg : (uint8_t*)malloc(total);
  if (len > 0) memcpy(msg, data, len);
  msg[len] = 0x80;
  memset(msg + len + 1, 0, total - len - 9);
  for (int i = 0; i < 8; i++) msg[total - 1 - i] = (uint8_t)(bit_len >> (i * 8));
  for (size_t off = 0; off < total; off += 64) {
    uint32_t w[64];
    for (int i = 0; i < 16; i++) {
      w[i] = ((uint32_t)msg[off + i*4] << 24) | ((uint32_t)msg[off + i*4 + 1] << 16) |
             ((uint32_t)msg[off + i*4 + 2] << 8) | (uint32_t)msg[off + i*4 + 3];
    }
    for (int i = 16; i < 64; i++) {
      uint32_t s0 = rotr32(w[i-15], 7) ^ rotr32(w[i-15], 18) ^ (w[i-15] >> 3);
      uint32_t s1 = rotr32(w[i-2], 17) ^ rotr32(w[i-2], 19) ^ (w[i-2] >> 10);
      w[i] = w[i-16] + s0 + w[i-7] + s1;
    }
    uint32_t a=H[0],b=H[1],c=H[2],d=H[3],e=H[4],f=H[5],g=H[6],hh=H[7];
    for (int i = 0; i < 64; i++) {
      uint32_t S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
      uint32_t ch = (e & f) ^ ((~e) & g);
      uint32_t t1 = hh + S1 + ch + K[i] + w[i];
      uint32_t S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
      uint32_t maj = (a & b) ^ (a & c) ^ (b & c);
      uint32_t t2 = S0 + maj;
      hh = g; g = f; f = e; e = d + t1; d = c; c = b; b = a; a = t1 + t2;
    }
    H[0]+=a; H[1]+=b; H[2]+=c; H[3]+=d; H[4]+=e; H[5]+=f; H[6]+=g; H[7]+=hh;
  }
  if (msg != stack_msg) free(msg);
  for (int i = 0; i < 8; i++) {
    out[i*4 + 0] = (uint8_t)(H[i] >> 24);
    out[i*4 + 1] = (uint8_t)(H[i] >> 16);
    out[i*4 + 2] = (uint8_t)(H[i] >> 8);
    out[i*4 + 3] = (uint8_t)(H[i]);
  }
}

void ss_sha256_hex(const uint8_t* data, size_t len, char out_hex[65]) {
  uint8_t digest[32];
  ss_sha256_raw(data, len, digest);
  static const char HX[] = "0123456789abcdef";
  for (int i = 0; i < 32; i++) {
    out_hex[i*2] = HX[digest[i] >> 4];
    out_hex[i*2 + 1] = HX[digest[i] & 0xf];
  }
  out_hex[64] = '\0';
}

static void ss_hmac_sha256_hex(const uint8_t* key, size_t key_len, const uint8_t* msg, size_t msg_len, char out_hex[65]) {
  uint8_t kblock[64];
  memset(kblock, 0, 64);
  if (key_len > 64) ss_sha256_raw(key, key_len, kblock);
  else if (key_len > 0) memcpy(kblock, key, key_len);

  uint8_t ipad[64], opad[64];
  for (int i = 0; i < 64; i++) { ipad[i] = kblock[i] ^ 0x36; opad[i] = kblock[i] ^ 0x5c; }

  uint8_t stack_in[320];
  size_t in_len = 64u + msg_len;
  uint8_t* in_buf = in_len <= sizeof(stack_in) ? stack_in : (uint8_t*)malloc(in_len);
  memcpy(in_buf, ipad, 64);
  if (msg_len > 0) memcpy(in_buf + 64, msg, msg_len);
  uint8_t inner[32];
  ss_sha256_raw(in_buf, in_len, inner);
  if (in_buf != stack_in) free(in_buf);

  uint8_t out_buf[96];
  memcpy(out_buf, opad, 64);
  memcpy(out_buf + 64, inner, 32);
  ss_sha256_hex(out_buf, 96, out_hex);
}

void ss_journal_append(SsRtHeader* h, const char* kind, int32_t from_state, int32_t to_state, int32_t event_id) {
  if (!h->record_journal) return;
  SsRtExtra* ex = ss_extra(h);
  if (ex->journal_len >= ex->journal_cap) {
    uint32_t ncap = ex->journal_cap ? ex->journal_cap * 2u : 16u;
    ex->journal = (SsJournalEntry*)realloc(ex->journal, sizeof(SsJournalEntry) * ncap);
    ex->journal_cap = ncap;
  }
  SsJournalEntry* e = &ex->journal[ex->journal_len];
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
  ss_sha256_hex((const uint8_t*)payload, (size_t)plen, e->hash);
  ex->journal_len++;
}

int32_t ss_journal_verify(SsRtHeader* h) {
  if (!h->extra) return 1;
  const char* prev = "genesis";
  for (uint32_t i = 0; i < h->extra->journal_len; i++) {
    SsJournalEntry* e = &h->extra->journal[i];
    if (strcmp(e->prev_hash, prev) != 0) return 0;
    char payload[256];
    int plen = snprintf(payload, sizeof(payload), "%u|%s|%d|%d|%d|%s",
                        e->seq, e->kind, e->from_state, e->to_state, e->event_id, e->prev_hash);
    char expected[65];
    ss_sha256_hex((const uint8_t*)payload, (size_t)plen, expected);
    if (strcmp(e->hash, expected) != 0) return 0;
    prev = e->hash;
  }
  return 1;
}

uint32_t ss_journal_len(SsRtHeader* h) {
  return h->extra ? h->extra->journal_len : 0;
}

/* Minimal recursive-descent JSON decoder into arena SsVal */
typedef struct { const char* p; const char* end; SsRtHeader* h; } JsonParser;

static void jp_ws(JsonParser* jp) {
  while (jp->p < jp->end && (*jp->p == ' ' || *jp->p == '\t' || *jp->p == '\n' || *jp->p == '\r')) jp->p++;
}

static SsVal jp_val(JsonParser* jp);

static SsVal jp_str(JsonParser* jp) {
  if (jp->p >= jp->end || *jp->p != '"') return SS_NULL;
  jp->p++;
  char stack[256];
  SsStrBuf sb = { stack, 0, sizeof(stack), false };
  while (jp->p < jp->end && *jp->p != '"') {
    if (*jp->p == '\\' && jp->p + 1 < jp->end) {
      jp->p++;
      char c = *jp->p++;
      if (c == 'n') c = '\n';
      else if (c == 'r') c = '\r';
      else if (c == 't') c = '\t';
      sb_append(&sb, &c, 1);
    } else {
      sb_append(&sb, jp->p++, 1);
    }
  }
  if (jp->p < jp->end && *jp->p == '"') jp->p++;
  SsStr* s = ss_str_copy_arena(jp->h, sb.buf, (uint32_t)sb.len);
  if (sb.on_heap) free(sb.buf);
  return ss_tag_ptr(SS_TAG_STR, s);
}

static SsVal jp_val(JsonParser* jp) {
  jp_ws(jp);
  if (jp->p >= jp->end) return SS_NULL;
  char c = *jp->p;
  if (c == '"') return jp_str(jp);
  if (c == 't' && jp->p + 4 <= jp->end && memcmp(jp->p, "true", 4) == 0) { jp->p += 4; return SS_TRUE; }
  if (c == 'f' && jp->p + 5 <= jp->end && memcmp(jp->p, "false", 5) == 0) { jp->p += 5; return SS_FALSE; }
  if (c == 'n' && jp->p + 4 <= jp->end && memcmp(jp->p, "null", 4) == 0) { jp->p += 4; return SS_NULL; }
  if (c == '[') {
    jp->p++;
    SsVal arr = ss_list_new(jp->h);
    jp_ws(jp);
    if (jp->p < jp->end && *jp->p == ']') { jp->p++; return arr; }
    while (jp->p < jp->end) {
      ss_list_push(jp->h, arr, jp_val(jp));
      jp_ws(jp);
      if (jp->p < jp->end && *jp->p == ',') { jp->p++; continue; }
      if (jp->p < jp->end && *jp->p == ']') { jp->p++; break; }
      break;
    }
    return arr;
  }
  if (c == '{') {
    jp->p++;
    SsVal rec = ss_rec_new(jp->h);
    jp_ws(jp);
    if (jp->p < jp->end && *jp->p == '}') { jp->p++; return rec; }
    while (jp->p < jp->end) {
      jp_ws(jp);
      SsVal k = jp_str(jp);
      jp_ws(jp);
      if (jp->p < jp->end && *jp->p == ':') jp->p++;
      SsVal v = jp_val(jp);
      if (ss_is_str(k)) ss_rec_set_sstr(jp->h, rec, ss_as_str(k), v);
      jp_ws(jp);
      if (jp->p < jp->end && *jp->p == ',') { jp->p++; continue; }
      if (jp->p < jp->end && *jp->p == '}') { jp->p++; break; }
      break;
    }
    return rec;
  }
  char* endp = NULL;
  double d = strtod(jp->p, &endp);
  if (endp != jp->p) { jp->p = endp; return ss_box_f64(d); }
  return SS_NULL;
}

SsVal ss_json_decode(SsRtHeader* h, SsVal sv) {
  SsStr* s = ss_val_to_sstr(h, sv);
  JsonParser jp = { s->ptr, s->ptr + s->len, h };
  return jp_val(&jp);
}

/* Native transact / sandbox rollback via flat durable struct snapshot */
void ss_tbuf_cow_durable(SsRtHeader* h, SsVal* slot) {
  if (__builtin_expect(!h->extra || h->extra->tx_len == 0, 1)) return;
  SsVal v = *slot;
  if (!ss_is_tbuf_v(v)) return;
  SsTypedBuf* tb = ss_as_tbuf(v);
  if (tb->rc <= 1 && !(tb->flags & SS_STR_ARENA)) return;
  SsTypedBuf* ht = (SsTypedBuf*)malloc(sizeof(SsTypedBuf));
  if (!ht) abort();
  ht->rc = 1;
  ht->len = tb->len;
  if (tb->flags & SS_TBUF_BITSET) {
    uint32_t nw = (tb->len + 63u) >> 6;
    ht->cap = nw > 0 ? nw : 1u;
    ht->flags = SS_TBUF_BITSET;
    ht->elem_kind = SS_ELEM_U64;
    ht->elem_size = 8;
    ht->_pad = 0;
    ht->data = (uint8_t*)calloc(ht->cap, 8);
    if (!ht->data) abort();
    if (nw > 0) memcpy(ht->data, tb->data, (size_t)nw * 8u);
    *slot = ss_tag_ptr(SS_TAG_TBUF, ht);
    if (!(tb->flags & SS_STR_ARENA) && tb->rc > 1) tb->rc--;
    return;
  }
  ht->cap = tb->cap > tb->len ? tb->cap : (tb->len > 8u ? tb->len : 8u);
  ht->flags = 0;
  ht->elem_kind = tb->elem_kind;
  ht->elem_size = tb->elem_size;
  ht->_pad = 0;
  ht->data = (uint8_t*)malloc((size_t)ht->cap * (size_t)ht->elem_size);
  if (!ht->data) abort();
  if (tb->len > 0) memcpy(ht->data, tb->data, (size_t)tb->len * (size_t)tb->elem_size);
  *slot = ss_tag_ptr(SS_TAG_TBUF, ht);
  if (!(tb->flags & SS_STR_ARENA) && tb->rc > 1) tb->rc--;
}

void ss_tx_begin(SsRtHeader* h, int32_t mode, uint64_t machine_bytes) {
  SsRtExtra* ex = ss_extra(h);
  if (ex->tx_len >= ex->tx_cap) {
    uint32_t ncap = ex->tx_cap ? ex->tx_cap * 2u : 4u;
    ex->tx_stack = (SsTxFrame*)realloc(ex->tx_stack, sizeof(SsTxFrame) * ncap);
    ex->tx_cap = ncap;
  }
  SsTxFrame* f = &ex->tx_stack[ex->tx_len++];
  memset(f, 0, sizeof(*f));
  f->mode = (uint8_t)mode;
  size_t dsize = machine_bytes > sizeof(SsRtHeader) ? (size_t)(machine_bytes - sizeof(SsRtHeader)) : 0;
  f->durable_size = dsize;
  if (dsize > 0) {
    f->saved_durable = (uint8_t*)malloc(dsize);
    memcpy(f->saved_durable, ((const uint8_t*)h) + sizeof(SsRtHeader), dsize);
    const SsVal* vals = (const SsVal*)f->saved_durable;
    size_t nvals = dsize / sizeof(SsVal);
    for (size_t i = 0; i < nvals; i++) {
      if (ss_is_tbuf_v(vals[i])) {
        SsTypedBuf* tb = ss_as_tbuf(vals[i]);
        if (!(tb->flags & SS_STR_ARENA)) tb->rc++;
      } else if (ss_is_rec_v(vals[i])) {
        SsRec* r = ss_as_rec(vals[i]);
        if (r->flags & SS_REC_MAP) r->rc++;
      }
    }
  }
}

void ss_tx_commit(SsRtHeader* h) {
  if (h->extra && h->extra->tx_len > 0) h->extra->tx_stack[h->extra->tx_len - 1u].committed = 1;
}

void ss_tx_rollback(SsRtHeader* h, SsVal reason) {
  if (h->extra && h->extra->tx_len > 0) {
    SsTxFrame* f = &h->extra->tx_stack[h->extra->tx_len - 1u];
    f->failed = 1;
    SsStr* s = ss_val_to_sstr(h, reason);
    size_t n = s->len < sizeof(f->error) - 1 ? s->len : sizeof(f->error) - 1;
    if (n > 0) memcpy(f->error, s->ptr, n);
    f->error[n] = '\0';
  }
}

SsVal ss_tx_end(SsRtHeader* h, SsVal val, uint64_t machine_bytes) {
  (void)machine_bytes;
  if (!h->extra || h->extra->tx_len == 0) {
    SsVal r = ss_rec_new(h);
    ss_rec_set_lit(h, r, "ok", 2, SS_TRUE);
    ss_rec_set_lit(h, r, "committed", 9, SS_TRUE);
    ss_rec_set_lit(h, r, "rolledBack", 10, SS_FALSE);
    ss_rec_set_lit(h, r, "value", 5, val);
    return r;
  }
  SsTxFrame f = h->extra->tx_stack[--h->extra->tx_len];
  bool should_commit = (f.mode == 0) ? !f.failed : (f.committed && !f.failed);
  if (f.saved_durable && f.durable_size > 0) {
    SsVal* cur_vals = (SsVal*)(((uint8_t*)h) + sizeof(SsRtHeader));
    const SsVal* saved_vals = (const SsVal*)f.saved_durable;
    size_t nvals = f.durable_size / sizeof(SsVal);
    if (!should_commit) {
      for (size_t i = 0; i < nvals; i++) {
        if (cur_vals[i] != saved_vals[i] && ss_is_tbuf_v(cur_vals[i])) ss_defer_push(h, cur_vals[i]);
      }
      memcpy(cur_vals, saved_vals, f.durable_size);
      for (size_t i = 0; i < nvals; i++) {
        if (ss_is_tbuf_v(saved_vals[i])) {
          SsTypedBuf* tb = ss_as_tbuf(saved_vals[i]);
          if (!(tb->flags & SS_STR_ARENA) && tb->rc > 1) tb->rc--;
        } else if (ss_is_rec_v(saved_vals[i])) {
          SsRec* r = ss_as_rec(saved_vals[i]);
          if ((r->flags & SS_REC_MAP) && r->rc > 1) r->rc--;
        }
      }
    } else {
      for (size_t i = 0; i < nvals; i++) {
        if (ss_is_tbuf_v(saved_vals[i])) {
          SsTypedBuf* tb = ss_as_tbuf(saved_vals[i]);
          if (!(tb->flags & SS_STR_ARENA)) {
            if (cur_vals[i] != saved_vals[i]) ss_defer_push(h, saved_vals[i]);
            else if (tb->rc > 1) tb->rc--;
          }
        } else if (ss_is_rec_v(saved_vals[i])) {
          SsRec* r = ss_as_rec(saved_vals[i]);
          if ((r->flags & SS_REC_MAP) && r->rc > 1) r->rc--;
        }
      }
    }
  }
  free(f.saved_durable);
  SsVal r = ss_rec_new(h);
  if (!should_commit) {
    const char* err = f.error[0] ? f.error : (f.mode == 1 ? "sandbox discarded" : "rollback");
    ss_rec_set_lit(h, r, "ok", 2, SS_FALSE);
    ss_rec_set_lit(h, r, "committed", 9, SS_FALSE);
    ss_rec_set_lit(h, r, "rolledBack", 10, SS_TRUE);
    ss_rec_set_lit(h, r, "error", 5, ss_str_lit(h, err, (uint32_t)strlen(err)));
  } else {
    ss_rec_set_lit(h, r, "ok", 2, SS_TRUE);
    ss_rec_set_lit(h, r, "committed", 9, SS_TRUE);
    ss_rec_set_lit(h, r, "rolledBack", 10, SS_FALSE);
    ss_rec_set_lit(h, r, "value", 5, val);
  }
  return r;
}

int32_t ss_check_propagate(SsRtHeader* h, SsVal val, int32_t mode) {
  if (!ss_is_rec_v(val)) return 0;
  SsVal okv = ss_get_prop_lit(h, val, "ok", 2);
  if (okv != SS_FALSE) return 0;
  if (mode == 1) ss_tx_rollback(h, ss_get_prop_lit(h, val, "error", 5));
  return 1;
}

/* Native postpone queue & FIFO replay */
void ss_postpone_event(SsRtHeader* h, int32_t event_id) {
  SsRtExtra* ex = ss_extra(h);
  if (ex->postponed_len >= ex->postponed_cap) {
    uint32_t ncap = ex->postponed_cap ? ex->postponed_cap * 2u : 8u;
    ex->postponed = (SsPostponedEvent*)realloc(ex->postponed, sizeof(SsPostponedEvent) * ncap);
    ex->postponed_cap = ncap;
  }
  SsPostponedEvent* pe = &ex->postponed[ex->postponed_len++];
  pe->event_id = event_id;
  uint32_t n = h->event_argc < 8u ? h->event_argc : 8u;
  pe->argc = n;
  for (uint32_t i = 0; i < n; i++) pe->args[i] = ss_promote(h, h->event_args[i]);
}

int32_t ss_pop_postponed(SsRtHeader* h, int32_t* out_event_id, SsVal out_args[8], int32_t* out_argc) {
  if (!h->extra || h->extra->postponed_len == 0) return 0;
  SsPostponedEvent pe = h->extra->postponed[0];
  h->extra->postponed_len--;
  if (h->extra->postponed_len > 0) {
    memmove(h->extra->postponed, h->extra->postponed + 1, sizeof(SsPostponedEvent) * h->extra->postponed_len);
  }
  *out_event_id = pe.event_id;
  *out_argc = (int32_t)pe.argc;
  for (uint32_t i = 0; i < pe.argc; i++) out_args[i] = pe.args[i];
  return 1;
}

/* Native capabilities: pty, clock, rand, crypto, json, fs */
static SsVal ss_base64_encode(SsRtHeader* h, SsStr* s) {
  static const char B64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  uint32_t out_len = ((s->len + 2u) / 3u) * 4u;
  char* buf = (char*)ss_arena_alloc(&h->arena, (size_t)out_len + 1u);
  uint32_t o = 0;
  for (uint32_t i = 0; i < s->len; i += 3) {
    uint32_t v = ((uint32_t)(uint8_t)s->ptr[i]) << 16;
    if (i + 1 < s->len) v |= ((uint32_t)(uint8_t)s->ptr[i + 1]) << 8;
    if (i + 2 < s->len) v |= (uint32_t)(uint8_t)s->ptr[i + 2];
    buf[o++] = B64[(v >> 18) & 63];
    buf[o++] = B64[(v >> 12) & 63];
    buf[o++] = (i + 1 < s->len) ? B64[(v >> 6) & 63] : '=';
    buf[o++] = (i + 2 < s->len) ? B64[v & 63] : '=';
  }
  buf[o] = '\0';
  return ss_tag_ptr(SS_TAG_STR, ss_str_alloc_arena(h, buf, o, SS_STR_ASCII));
}

static int b64_val(unsigned char c) {
  if (c >= 'A' && c <= 'Z') return c - 'A';
  if (c >= 'a' && c <= 'z') return c - 'a' + 26;
  if (c >= '0' && c <= '9') return c - '0' + 52;
  if (c == '+' || c == '-') return 62;
  if (c == '/' || c == '_') return 63;
  return -1;
}

static SsVal ss_base64_decode(SsRtHeader* h, SsStr* s) {
  uint32_t max_len = (s->len / 4u + 1u) * 3u;
  char* buf = (char*)ss_arena_alloc(&h->arena, (size_t)max_len + 1u);
  uint32_t o = 0;
  uint32_t val = 0;
  int bits = -8;
  for (uint32_t i = 0; i < s->len; i++) {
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
  return ss_tag_ptr(SS_TAG_STR, ss_str_alloc_arena(h, buf, o, is_all_ascii(buf, o) ? SS_STR_ASCII : 0u));
}

#include "statescript_s2_rt.inc"

SsVal ss_cap_call(SsRtHeader* h, const char* ns, uint32_t ns_len, const char* fn, uint32_t fn_len, SsVal args_list) {
  SsList* args = ss_is_list_v(args_list) ? ss_as_list(args_list) : NULL;
  SsVal s2_out = SS_NULL;
  if (ss_s2_cap_call(h, ns, ns_len, fn, fn_len, args, &s2_out)) return s2_out;
  uint32_t n = args ? args->len : 0;
  SsVal a0 = n > 0 ? args->items[0] : SS_NULL;
  SsVal a1 = n > 1 ? args->items[1] : SS_NULL;

  if (ns_len == 3 && memcmp(ns, "pty", 3) == 0) {
    SsStr* s = ss_val_to_sstr(h, a0);
    if (s->len > 0) fwrite(s->ptr, 1, s->len, stdout);
    if (fn_len == 7 && memcmp(fn, "writeln", 7) == 0) putchar('\n');
    return SS_NULL;
  }
  if (ns_len == 5 && memcmp(ns, "clock", 5) == 0) {
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    double ms = (double)ts.tv_sec * 1000.0 + (double)(ts.tv_nsec / 1000000L);
    if (fn_len == 3 && memcmp(fn, "now", 3) == 0) return ss_box_f64(ms);
    if (fn_len == 3 && memcmp(fn, "iso", 3) == 0) {
      struct tm tm_utc;
      gmtime_r(&ts.tv_sec, &tm_utc);
      char buf[40];
      int k = snprintf(buf, sizeof(buf), "%04d-%02d-%02dT%02d:%02d:%02d.%03ldZ",
                       tm_utc.tm_year + 1900, tm_utc.tm_mon + 1, tm_utc.tm_mday,
                       tm_utc.tm_hour, tm_utc.tm_min, tm_utc.tm_sec, ts.tv_nsec / 1000000L);
      return ss_tag_ptr(SS_TAG_STR, ss_str_copy_arena(h, buf, (uint32_t)k));
    }
  }
  if (ns_len == 4 && memcmp(ns, "rand", 4) == 0) {
    SsRtExtra* ex = ss_extra(h);
    uint64_t x = ex->rng_state;
    x ^= x << 13; x ^= x >> 7; x ^= x << 17;
    ex->rng_state = x;
    double u = (double)(x >> 11) * (1.0 / 9007199254740992.0);
    if (fn_len == 5 && memcmp(fn, "float", 5) == 0) return ss_box_f64(u);
    if (fn_len == 3 && memcmp(fn, "int", 3) == 0) {
      double lo = n > 0 ? ss_unbox_f64(a0) : 0.0;
      double hi = n > 1 ? ss_unbox_f64(a1) : 100.0;
      return ss_box_f64(floor(lo + u * (hi - lo + 1.0)));
    }
  }
  if (ns_len == 6 && memcmp(ns, "crypto", 6) == 0) {
    if (fn_len == 6 && memcmp(fn, "sha256", 6) == 0) {
      SsStr* s = ss_val_to_sstr(h, a0);
      char hex[65];
      ss_sha256_hex((const uint8_t*)s->ptr, s->len, hex);
      return ss_tag_ptr(SS_TAG_STR, ss_str_copy_arena(h, hex, 64));
    }
    if (fn_len == 2 && memcmp(fn, "eq", 2) == 0) {
      SsStr* sa = ss_val_to_sstr(h, a0);
      SsStr* sb = ss_val_to_sstr(h, a1);
      if (sa->len != sb->len) return SS_FALSE;
      volatile uint8_t diff = 0;
      for (uint32_t i = 0; i < sa->len; i++) diff |= (uint8_t)(sa->ptr[i] ^ sb->ptr[i]);
      return diff == 0 ? SS_TRUE : SS_FALSE;
    }
    if (fn_len == 12 && memcmp(fn, "base64Encode", 12) == 0) {
      return ss_base64_encode(h, ss_val_to_sstr(h, a0));
    }
    if (fn_len == 12 && memcmp(fn, "base64Decode", 12) == 0) {
      return ss_base64_decode(h, ss_val_to_sstr(h, a0));
    }
    if (fn_len == 10 && memcmp(fn, "hmacSha256", 10) == 0) {
      SsStr* sk = ss_val_to_sstr(h, a0);
      SsStr* sm = ss_val_to_sstr(h, a1);
      char hex[65];
      ss_hmac_sha256_hex((const uint8_t*)sk->ptr, sk->len, (const uint8_t*)sm->ptr, sm->len, hex);
      return ss_tag_ptr(SS_TAG_STR, ss_str_copy_arena(h, hex, 64));
    }
  }
  if (ns_len == 4 && memcmp(ns, "json", 4) == 0) {
    if (fn_len == 6 && memcmp(fn, "encode", 6) == 0) return ss_json_encode(h, a0);
    if (fn_len == 6 && memcmp(fn, "decode", 6) == 0) return ss_json_decode(h, a0);
  }
  if (ns_len == 2 && memcmp(ns, "fs", 2) == 0) {
    SsStr* p = ss_val_to_sstr(h, a0);
    char path[1024];
    size_t pl = p->len < sizeof(path) - 1 ? p->len : sizeof(path) - 1;
    memcpy(path, p->ptr, pl);
    path[pl] = '\0';
    if (fn_len == 6 && memcmp(fn, "exists", 6) == 0) {
      FILE* f = fopen(path, "rb");
      if (f) { fclose(f); return SS_TRUE; }
      return SS_FALSE;
    }
    if (fn_len == 5 && memcmp(fn, "write", 5) == 0) {
      SsStr* body = ss_val_to_sstr(h, a1);
      FILE* f = fopen(path, "wb");
      if (!f) return ss_rec_make2(h, (SsStr*)&SS_EMPTY_STR, SS_FALSE, (SsStr*)&SS_EMPTY_STR, SS_NULL);
      if (body->len > 0) fwrite(body->ptr, 1, body->len, f);
      fclose(f);
      SsVal r = ss_rec_new(h);
      ss_rec_set_lit(h, r, "ok", 2, SS_TRUE);
      ss_rec_set_lit(h, r, "path", 4, a0);
      return r;
    }
    if (fn_len == 4 && memcmp(fn, "read", 4) == 0) {
      FILE* f = fopen(path, "rb");
      if (!f) return SS_NULL;
      fseek(f, 0, SEEK_END);
      long sz = ftell(f);
      fseek(f, 0, SEEK_SET);
      char* buf = (char*)ss_arena_alloc(&h->arena, (size_t)sz + 1u);
      size_t rd = sz > 0 ? fread(buf, 1, (size_t)sz, f) : 0;
      fclose(f);
      buf[rd] = '\0';
      SsVal txt = ss_tag_ptr(SS_TAG_STR, ss_str_alloc_arena(h, buf, (uint32_t)rd, is_all_ascii(buf, (uint32_t)rd) ? SS_STR_ASCII : 0u));
      SsVal r = ss_rec_new(h);
      ss_rec_set_lit(h, r, "path", 4, a0);
      ss_rec_set_lit(h, r, "text", 4, txt);
      ss_rec_set_lit(h, r, "bytes", 5, ss_box_f64((double)rd));
      return r;
    }
  }
  return SS_NULL;
}
