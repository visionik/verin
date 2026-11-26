#ifndef STATESCRIPT_RT_H
#define STATESCRIPT_RT_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/*
 * 64-bit NaN-boxed StateScript value (`SsVal`):
 *   - Any IEEE-754 double (except negative quiet-NaN prefix 0xfff8..) lives unboxed!
 *   - Quiet-NaN tagged payloads (bits 63..48):
 *       0xfff8: null
 *       0xfff9: bool (bit 0 = 0|1)
 *       0xfffa: SsStr*  (48-bit pointer)
 *       0xfffb: SsList* (48-bit pointer)
 *       0xfffc: SsRec*  (48-bit pointer)
 */
typedef uint64_t SsVal;

#define SS_QNAN_MASK  0xfff8000000000000ULL
#define SS_TAG_MASK   0xffff000000000000ULL
#define SS_PTR_MASK   0x0000ffffffffffffULL

#define SS_NULL       0xfff8000000000000ULL
#define SS_TAG_BOOL   0xfff9000000000000ULL
#define SS_FALSE      0xfff9000000000000ULL
#define SS_TRUE       0xfff9000000000001ULL
#define SS_TAG_STR    0xfffa000000000000ULL
#define SS_TAG_LIST   0xfffb000000000000ULL
#define SS_TAG_REC    0xfffc000000000000ULL

#define SS_STR_ASCII  1u
#define SS_STR_ARENA  2u
#define SS_STR_STATIC 4u

typedef struct SsStr {
  uint32_t rc;
  uint32_t len;
  uint32_t flags;
  uint32_t hash;
  const char* ptr;
} SsStr;

typedef struct SsList {
  uint32_t rc;
  uint32_t len;
  uint32_t cap;
  uint32_t flags;
  SsVal* items;
} SsList;

typedef struct SsRecEntry {
  SsStr* key;
  SsVal val;
  uint32_t hash;
  uint8_t state; /* 0 = empty, 1 = occupied, 2 = tombstone */
} SsRecEntry;

typedef struct SsRec {
  uint32_t rc;
  uint32_t len;
  uint32_t used; /* occupied + tombstones */
  uint32_t cap;
  uint32_t flags;
  SsRecEntry* entries;
} SsRec;

typedef struct SsArenaSlab {
  struct SsArenaSlab* next;
  size_t cap;
  size_t used;
  uint8_t data[];
} SsArenaSlab;

typedef struct SsArena {
  SsArenaSlab* head;
  SsArenaSlab* cur;
} SsArena;

typedef struct SsEmit {
  const char* port;
  uint32_t port_len;
  uint32_t argc;
  SsVal args[8];
} SsEmit;

typedef struct SsEmitBuf {
  SsEmit* items;
  uint32_t len;
  uint32_t cap;
} SsEmitBuf;

/*
 * Embedded as field 0 of every LLVM-generated `%MachineState` struct.
 * Layout MUST stay synchronized with `%SsRtHeader` in `src/llvm-emit.ts`!
 */
typedef struct SsRtHeader {
  int32_t state_id;           /* 0 */
  int32_t fuel_remaining;     /* 1 */
  int32_t fuel_limit;         /* 2 */
  int32_t pending_target_id;  /* 3 (-1 = none) */
  uint8_t done;               /* 4 */
  uint8_t check_invariants;   /* 5 */
  uint8_t record_journal;     /* 6 */
  uint8_t lazy_snapshots;     /* 7 */
  SsVal output;               /* 8 */
  SsVal subject;              /* 9 */
  const SsVal* event_args;    /* 10 */
  uint32_t event_argc;        /* 11 */
  uint32_t transition_seq;    /* 12 */
  SsVal pending_args;         /* 13 (SsList or SS_NULL) */
  SsArena arena;              /* 14 */
  SsEmitBuf emits;            /* 15 */
  SsVal* defer_free;          /* 16 */
  uint32_t defer_len;         /* 17 */
  uint32_t defer_cap;         /* 18 */
} SsRtHeader;

/* Runtime lifecycle */
void ss_rt_init(SsRtHeader* h, int32_t initial_state_id, int32_t fuel_limit, uint8_t fast_mode);
void ss_rt_reset_step(SsRtHeader* h);
void ss_rt_destroy(SsRtHeader* h);

/* Boxing & unboxing */
SsVal ss_box_f64(double d);
double ss_unbox_f64(SsVal v);
int32_t ss_unbox_i32(SsVal v);
int32_t ss_is_truthy(SsVal v);

/* Traps (cold paths) */
void ss_trap_fuel(SsRtHeader* h) __attribute__((cold, noreturn));
void ss_trap_invariant(SsRtHeader* h, int32_t idx) __attribute__((cold, noreturn));

/* Durable promotion, release & O(1) in-place CoW mutations */
SsVal ss_promote(SsRtHeader* h, SsVal v);
void ss_store_durable(SsRtHeader* h, SsVal* slot, SsVal v);
void ss_rec_set_durable(SsRtHeader* h, SsVal* slot, SsVal key, SsVal val);
void ss_rec_del_durable(SsRtHeader* h, SsVal* slot, SsVal key);
void ss_list_append_durable(SsRtHeader* h, SsVal* slot, SsVal item);
void ss_list_slice1_durable(SsRtHeader* h, SsVal* slot);

/* Strings (zero-copy slices + SIMD memchr scanning) */
SsVal ss_str_lit(SsRtHeader* h, const char* ptr, uint32_t len);
SsVal ss_str_concat(SsRtHeader* h, SsVal a, SsVal b);
int32_t ss_str_index_of(SsRtHeader* h, SsVal s, SsVal sub, int32_t from);
SsVal ss_str_slice2(SsRtHeader* h, SsVal v, int32_t start);
SsVal ss_str_slice3(SsRtHeader* h, SsVal v, int32_t start, int32_t end);
int32_t ss_str_starts(SsRtHeader* h, SsVal s, SsVal pref);
int32_t ss_str_ends(SsRtHeader* h, SsVal s, SsVal suf);
int32_t ss_str_char_code(SsRtHeader* h, SsVal s, int32_t idx);
SsVal ss_str_trim(SsRtHeader* h, SsVal s);
SsVal ss_str_split(SsRtHeader* h, SsVal s, SsVal sep);
SsVal ss_str_lower(SsRtHeader* h, SsVal s);
SsVal ss_str_upper(SsRtHeader* h, SsVal s);
SsVal ss_str_replace(SsRtHeader* h, SsVal s, SsVal from, SsVal to);
SsVal ss_str_before(SsRtHeader* h, SsVal s, SsVal delim);
SsVal ss_str_after(SsRtHeader* h, SsVal s, SsVal delim);
SsVal ss_str_uri_encode(SsRtHeader* h, SsVal s);
SsVal ss_str_uri_decode(SsRtHeader* h, SsVal s);
int32_t ss_str_is_int(SsRtHeader* h, SsVal s);
int32_t ss_str_matches(SsRtHeader* h, SsVal s, SsVal pat);
SsVal ss_json_encode(SsRtHeader* h, SsVal v);
SsVal ss_to_str(SsRtHeader* h, SsVal v);
double ss_to_int(SsVal v);

/* Lists & Records (CoW open-addressed hash maps) */
SsVal ss_list_new(SsRtHeader* h);
SsVal ss_list_push(SsRtHeader* h, SsVal list, SsVal item);
SsVal ss_list_extend(SsRtHeader* h, SsVal list, SsVal src);
SsVal ss_list_slice(SsRtHeader* h, SsVal list, int32_t start);
int32_t ss_is_list(SsVal v);
int32_t ss_iter_len(SsVal v);
SsVal ss_iter_get(SsVal v, int32_t idx);
SsVal ss_list_join(SsRtHeader* h, SsVal list, SsVal sep);
SsVal ss_list_reverse(SsRtHeader* h, SsVal v);

SsVal ss_rec_new(SsRtHeader* h);
SsVal ss_rec_new_cap(SsRtHeader* h, uint32_t cap);
SsVal ss_rec_set_lit(SsRtHeader* h, SsVal rec, const char* k, uint32_t klen, SsVal val);
SsVal ss_rec_set_sstr(SsRtHeader* h, SsVal rec, SsStr* key, SsVal val);
SsVal ss_rec_set_dyn(SsRtHeader* h, SsVal rec, SsVal key, SsVal val);
SsVal ss_rec_del_dyn(SsRtHeader* h, SsVal rec, SsVal key);
SsVal ss_rec_merge(SsRtHeader* h, SsVal rec, SsVal src);
int32_t ss_is_record(SsVal v);
int32_t ss_has_prop_lit(SsVal obj, const char* k, uint32_t klen);
int32_t ss_has_prop_h(SsVal obj, const char* k, uint32_t klen, uint32_t hash);
SsVal ss_get_prop_lit(SsRtHeader* h, SsVal obj, const char* k, uint32_t klen);
SsVal ss_get_prop_h(SsRtHeader* h, SsVal obj, const char* k, uint32_t klen, uint32_t hash);
SsVal ss_get_index(SsRtHeader* h, SsVal obj, SsVal idx);
SsVal ss_rec_keys(SsRtHeader* h, SsVal obj);
SsVal ss_rec_values(SsRtHeader* h, SsVal obj);
SsVal ss_rec_entries(SsRtHeader* h, SsVal obj);

/* Polymorphic operators & builtins */
int32_t ss_val_len(SsVal v);
int32_t ss_val_eq_i32(SsVal a, SsVal b);
int32_t ss_val_has(SsRtHeader* h, SsVal obj, SsVal key);
SsVal ss_bin_op(SsRtHeader* h, int32_t op, SsVal a, SsVal b);
SsVal ss_un_op(SsRtHeader* h, int32_t op, SsVal a);
int32_t ss_in_range(SsVal v, double start, double end, int32_t inclusive);
SsVal ss_range_new(SsRtHeader* h, SsVal start, SsVal end, int32_t inclusive);

/* Machine control & zero-alloc emits */
SsVal ss_event_arg(SsRtHeader* h, uint32_t idx);
void ss_emit_event(SsRtHeader* h, const char* port, uint32_t port_len, SsVal args_list);
void ss_emit0(SsRtHeader* h, const char* port, uint32_t port_len);
void ss_emit1(SsRtHeader* h, const char* port, uint32_t port_len, SsVal a0);
void ss_emit2(SsRtHeader* h, const char* port, uint32_t port_len, SsVal a0, SsVal a1);
void ss_emit3(SsRtHeader* h, const char* port, uint32_t port_len, SsVal a0, SsVal a1, SsVal a2);
void ss_transition(SsRtHeader* h, int32_t target_id, SsVal args_list);
void ss_finish(SsRtHeader* h, int32_t final_id, SsVal result);
SsVal ss_math_call(SsRtHeader* h, const char* fn, uint32_t fn_len, SsVal args_list);
SsVal ss_method_call(SsRtHeader* h, const char* fn, uint32_t fn_len, SsVal target, SsVal args_list);

/* Formatting / debug */
void ss_val_print(SsVal v);

#ifdef __cplusplus
}
#endif

#endif /* STATESCRIPT_RT_H */
