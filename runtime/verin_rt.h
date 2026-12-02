#ifndef VERIN_RT_H
#define VERIN_RT_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#if defined(__GNUC__) || defined(__clang__)
#define VERIN_API __attribute__((visibility("default")))
#else
#define VERIN_API
#endif

/*
 * 64-bit NaN-boxed StateScript value (`VerinVal`):
 *   - Any IEEE-754 double (except negative quiet-NaN prefix 0xfff8..) lives unboxed!
 *   - Quiet-NaN tagged payloads (bits 63..48):
 *       0xfff8: null
 *       0xfff9: bool (bit 0 = 0|1)
 *       0xfffa: VerinStr*  (48-bit pointer)
 *       0xfffb: VerinList* (48-bit pointer)
 *       0xfffc: VerinRec*  (48-bit pointer)
 */
typedef uint64_t VerinVal;

#define VERIN_QNAN_MASK  0xfff8000000000000ULL
#define VERIN_TAG_MASK   0xffff000000000000ULL
#define VERIN_PTR_MASK   0x0000ffffffffffffULL

#define VERIN_NULL       0xfff8000000000000ULL
#define VERIN_TAG_BOOL   0xfff9000000000000ULL
#define VERIN_FALSE      0xfff9000000000000ULL
#define VERIN_TRUE       0xfff9000000000001ULL
#define VERIN_TAG_STR    0xfffa000000000000ULL
#define VERIN_TAG_LIST   0xfffb000000000000ULL
#define VERIN_TAG_REC    0xfffc000000000000ULL
#define VERIN_TAG_STRUCT 0xfffd000000000000ULL
#define VERIN_TAG_TBUF   0xfffe000000000000ULL
#define VERIN_TAG_CURSOR 0xffff000000000000ULL

#define VERIN_STR_ASCII   1u
#define VERIN_STR_ARENA   2u
#define VERIN_STR_STATIC  4u
#define VERIN_REC_FLAT    8u
#define VERIN_REC_INLINE  16u
#define VERIN_STR_BUILDER 32u
#define VERIN_TBUF_SLICE  64u
#define VERIN_TBUF_BITSET 128u
#define VERIN_REC_MAP     256u
#define VERIN_REC_LRU     512u
#define VERIN_FLAG_SHARED 1024u /* Freeze-on-share immutable value: atomic RC + COW on mutation */

typedef struct VerinStr {
  uint32_t rc;
  uint32_t len;
  uint32_t flags;
  uint32_t hash;
  const char* ptr;
} VerinStr;

typedef struct VerinStrBuilder {
  VerinStr base;
  uint32_t cap;
  uint32_t _pad;
} VerinStrBuilder;

typedef struct VerinList {
  uint32_t rc;
  uint32_t len;
  uint32_t cap;
  uint32_t flags;
  VerinVal* items;
} VerinList;

typedef struct VerinRecEntry {
  VerinStr* key;
  VerinVal val;
  uint32_t hash;
  uint8_t state; /* 0 = empty, 1 = occupied, 2 = tombstone */
} VerinRecEntry;

typedef struct VerinRec {
  uint32_t rc;
  uint32_t len;
  uint32_t used; /* occupied + tombstones */
  uint32_t cap;
  uint32_t flags;
  VerinRecEntry* entries;
} VerinRec;

typedef struct VerinStructDesc {
  const char* name;
  uint32_t name_len;
  uint32_t nfields;
  const VerinStr* const* field_names;
} VerinStructDesc;

typedef struct VerinStruct {
  uint32_t rc;
  uint32_t flags;
  const VerinStructDesc* desc;
  VerinVal fields[];
} VerinStruct;

typedef enum VerinElemKind {
  VERIN_ELEM_U8   = 0,
  VERIN_ELEM_I8   = 1,
  VERIN_ELEM_U16  = 2,
  VERIN_ELEM_I16  = 3,
  VERIN_ELEM_U32  = 4,
  VERIN_ELEM_I32  = 5,
  VERIN_ELEM_U64  = 6,
  VERIN_ELEM_I64  = 7,
  VERIN_ELEM_F32  = 8,
  VERIN_ELEM_F64  = 9,
  VERIN_ELEM_BOOL = 10,
  VERIN_ELEM_VAL  = 11
} VerinElemKind;

typedef struct VerinTypedBuf {
  uint32_t rc;
  uint32_t len;
  uint32_t cap;
  uint32_t flags;
  uint8_t elem_kind;
  uint8_t elem_size;
  uint16_t _pad;
  uint8_t* data;
} VerinTypedBuf;

typedef struct VerinCursor {
  const uint8_t* base;
  uint32_t pos;
  uint32_t len;
  uint32_t flags;
} VerinCursor;

/* Inline NaN-boxing tag predicates & pointer accessors (usable by native C drivers) */
static inline bool verin_is_num(VerinVal v) { return (v & VERIN_QNAN_MASK) != VERIN_QNAN_MASK; }
static inline bool verin_is_null(VerinVal v) { return v == VERIN_NULL; }
static inline bool verin_is_bool(VerinVal v) { return (v & VERIN_TAG_MASK) == VERIN_TAG_BOOL; }
static inline bool verin_is_str(VerinVal v) { return (v & VERIN_TAG_MASK) == VERIN_TAG_STR; }
static inline bool verin_is_list_v(VerinVal v) { return (v & VERIN_TAG_MASK) == VERIN_TAG_LIST; }
static inline bool verin_is_rec_v(VerinVal v) { return (v & VERIN_TAG_MASK) == VERIN_TAG_REC; }
static inline bool verin_is_struct_v(VerinVal v) { return (v & VERIN_TAG_MASK) == VERIN_TAG_STRUCT; }
static inline bool verin_is_tbuf_v(VerinVal v) { return (v & VERIN_TAG_MASK) == VERIN_TAG_TBUF; }
static inline bool verin_is_cursor_v(VerinVal v) { return (v & VERIN_TAG_MASK) == VERIN_TAG_CURSOR; }

static inline VerinStr* verin_as_str(VerinVal v) { return (VerinStr*)(uintptr_t)(v & VERIN_PTR_MASK); }
static inline VerinList* verin_as_list(VerinVal v) { return (VerinList*)(uintptr_t)(v & VERIN_PTR_MASK); }
static inline VerinRec* verin_as_rec(VerinVal v) { return (VerinRec*)(uintptr_t)(v & VERIN_PTR_MASK); }
static inline VerinStruct* verin_as_struct(VerinVal v) { return (VerinStruct*)(uintptr_t)(v & VERIN_PTR_MASK); }
static inline VerinTypedBuf* verin_as_tbuf(VerinVal v) { return (VerinTypedBuf*)(uintptr_t)(v & VERIN_PTR_MASK); }
static inline VerinCursor* verin_as_cursor(VerinVal v) { return (VerinCursor*)(uintptr_t)(v & VERIN_PTR_MASK); }
static inline VerinVal verin_tag_ptr(uint64_t tag, const void* p) { return tag | ((uint64_t)(uintptr_t)p & VERIN_PTR_MASK); }

typedef struct VerinArenaSlab {
  struct VerinArenaSlab* next;
  size_t cap;
  size_t used;
  uint8_t data[];
} VerinArenaSlab;

typedef struct VerinArena {
  VerinArenaSlab* head;
  VerinArenaSlab* cur;
} VerinArena;

typedef struct VerinEmit {
  const char* port;
  uint32_t port_len;
  uint32_t argc;
  VerinVal args[8];
} VerinEmit;

typedef struct VerinEmitBuf {
  VerinEmit* items;
  uint32_t len;
  uint32_t cap;
} VerinEmitBuf;

typedef struct VerinJournalEntry {
  uint32_t seq;
  int32_t from_state;
  int32_t to_state;
  int32_t event_id;
  char kind[16];
  char prev_hash[65];
  char hash[65];
} VerinJournalEntry;

typedef struct VerinTxFrame {
  uint8_t mode;      /* 0 = transact, 1 = sandbox */
  uint8_t committed;
  uint8_t failed;
  char error[128];
  uint8_t* saved_durable;
  size_t durable_size;
} VerinTxFrame;

typedef struct VerinPostponedEvent {
  int32_t event_id;
  uint32_t argc;
  VerinVal args[8];
} VerinPostponedEvent;

typedef enum VerinCancelReason {
  VERIN_CANCEL_NONE = 0,
  VERIN_CANCEL_CANCELLED = 1,
  VERIN_CANCEL_TIMEOUT = 2
} VerinCancelReason;

typedef struct VerinCancelToken {
  volatile uint32_t cancelled; /* 0 = active, 1 = cancelled, 2 = timeout (accessed via __atomic_*) */
  int wake_rd;                 /* eventfd (Linux) or pipe read end (POSIX), -1 if unused */
  int wake_wr;                 /* eventfd (same as wake_rd on Linux) or pipe write end, -1 if unused */
  int64_t deadline_ns;         /* CLOCK_MONOTONIC deadline in ns; 0 = unbounded */
} VerinCancelToken;

typedef struct VerinCapAttenuation {
  const char* const* sh_allow;
  uint32_t sh_allow_len;
  uint8_t has_sh_allow;
  const char* const* fs_readonly;
  uint32_t fs_readonly_len;
  uint8_t has_fs_readonly;
  const char* const* fs_allow;
  uint32_t fs_allow_len;
  uint8_t has_fs_allow;
  const char* const* web_allow;
  uint32_t web_allow_len;
  uint8_t has_web_allow;
  int32_t net_listen_port;
  uint8_t net_listen_denied;
} VerinCapAttenuation;

typedef struct VerinRtExtra {
  VerinJournalEntry* journal;
  uint32_t journal_len;
  uint32_t journal_cap;
  VerinTxFrame* tx_stack;
  uint32_t tx_len;
  uint32_t tx_cap;
  VerinPostponedEvent* postponed;
  uint32_t postponed_len;
  uint32_t postponed_cap;
  uint64_t rng_state;
  int32_t current_event_id;
  uint64_t transition_seq;
  char trace_id[33];
  VerinCancelToken* cancel;
  const VerinCapAttenuation* cap_attenuation;
  int64_t within_deadline_ns;
  uint32_t stderr_tail_bytes;
  uint32_t kill_grace_ms;
  void* trap_jmp;
  char trap_msg[128];
} VerinRtExtra;

/*
 * Embedded as field 0 of every LLVM-generated `%MachineState` struct.
 * Layout MUST stay synchronized with `%VerinRtHeader` in `src/llvm-emit.ts`!
 */
typedef struct VerinRtHeader {
  int32_t state_id;           /* 0 */
  int32_t fuel_remaining;     /* 1 */
  int32_t fuel_limit;         /* 2 */
  int32_t pending_target_id;  /* 3 (-1 = none) */
  uint8_t done;               /* 4 */
  uint8_t check_invariants;   /* 5 */
  uint8_t record_journal;     /* 6 */
  uint8_t lazy_snapshots;     /* 7 */
  VerinVal output;               /* 8 */
  VerinVal subject;              /* 9 */
  const VerinVal* event_args;    /* 10 */
  uint32_t event_argc;        /* 11 */
  uint32_t transition_seq;    /* 12 */
  VerinVal pending_args;         /* 13 (VerinList or VERIN_NULL) */
  VerinArena arena;              /* 14 */
  VerinEmitBuf emits;            /* 15 */
  VerinVal* defer_free;          /* 16 */
  uint32_t defer_len;         /* 17 */
  uint32_t defer_cap;         /* 18 */
  VerinRtExtra* extra;           /* 19 (lazy-allocated journal/tx/postpone/rng) */
} VerinRtHeader;

/* Runtime lifecycle */
void verin_rt_init(VerinRtHeader* h, int32_t initial_state_id, int32_t fuel_limit, uint8_t fast_mode);
VERIN_API void verin_rt_reset_step(VerinRtHeader* h);
void verin_rt_destroy(VerinRtHeader* h);

/* Boxing & unboxing */
VERIN_API VerinVal verin_box_f64(double d);
VERIN_API double verin_unbox_f64(VerinVal v);
VERIN_API int32_t verin_unbox_i32(VerinVal v);
VERIN_API int32_t verin_is_truthy(VerinVal v);

/* Traps (cold paths) */
void verin_trap_fuel(VerinRtHeader* h) __attribute__((cold, noreturn));
void verin_trap_invariant(VerinRtHeader* h, int32_t idx) __attribute__((cold, noreturn));

/* Durable promotion, release & O(1) in-place CoW mutations */
VERIN_API VerinVal verin_promote(VerinRtHeader* h, VerinVal v);
VERIN_API void verin_release_val(VerinVal v);
void verin_store_durable(VerinRtHeader* h, VerinVal* slot, VerinVal v);
void verin_rec_set_durable(VerinRtHeader* h, VerinVal* slot, VerinVal key, VerinVal val);
void verin_rec_del_durable(VerinRtHeader* h, VerinVal* slot, VerinVal key);
void verin_list_append_durable(VerinRtHeader* h, VerinVal* slot, VerinVal item);
void verin_list_set_durable(VerinRtHeader* h, VerinVal* slot, VerinVal kv, int32_t op, VerinVal val);
void verin_list_slice1_durable(VerinRtHeader* h, VerinVal* slot);
void verin_list_shift_push_durable(VerinRtHeader* h, VerinVal* slot, VerinVal item);
void verin_list_remove_eq_durable(VerinRtHeader* h, VerinVal* slot, VerinVal target);
void verin_list_move_back_durable(VerinRtHeader* h, VerinVal* slot, VerinVal target);

/* Strings (zero-copy slices + SIMD memchr scanning) */
VERIN_API VerinVal verin_str_lit(VerinRtHeader* h, const char* ptr, uint32_t len);
VerinVal verin_str_concat(VerinRtHeader* h, VerinVal a, VerinVal b);
VerinVal verin_str_append_local(VerinRtHeader* h, VerinVal a, VerinVal b);
VerinVal verin_str_append_byte(VerinRtHeader* h, VerinVal a, int32_t ch);
VerinVal verin_str_append_bytes2(VerinRtHeader* h, VerinVal a, int32_t c0, int32_t c1);
VerinVal verin_str_append_bytes3(VerinRtHeader* h, VerinVal a, int32_t c0, int32_t c1, int32_t c2);
char* verin_sbuf_grow(VerinRtHeader* h, char* old_ptr, uint32_t len, uint32_t need, uint32_t* cap_out);
uint64_t verin_sbuf_grow_pack(VerinRtHeader* h, char* old_ptr, uint32_t len, uint32_t need, uint32_t cur_cap);
VerinVal verin_sbuf_finish(VerinRtHeader* h, char* ptr, uint32_t len, int32_t is_ascii);
char* verin_sbuf_append_raw(VerinRtHeader* h, char* ptr, uint32_t* len_io, uint32_t* cap_io, const char* src, uint32_t slen);
char* verin_sbuf_append_val(VerinRtHeader* h, char* ptr, uint32_t* len_io, uint32_t* cap_io, uint8_t* ascii_io, VerinVal v);
char* verin_sbuf_append_slice(VerinRtHeader* h, char* ptr, uint32_t* len_io, uint32_t* cap_io, uint8_t* ascii_io, VerinVal src_v, int32_t start, int32_t end);
VerinVal* verin_lbuf_grow(VerinRtHeader* h, VerinVal* old_ptr, uint32_t len, uint32_t need, uint32_t* cap_out);
VerinVal verin_lbuf_finish(VerinRtHeader* h, VerinVal* ptr, uint32_t len, uint32_t cap);
VerinVal verin_str_append_slice(VerinRtHeader* h, VerinVal a, VerinVal src, int32_t start, int32_t end);
int32_t verin_str_index_of(VerinRtHeader* h, VerinVal s, VerinVal sub, int32_t from);
int32_t verin_str_index_of_byte(VerinRtHeader* h, VerinVal s, int32_t ch, int32_t from);
VerinVal verin_str_slice2(VerinRtHeader* h, VerinVal v, int32_t start);
VerinVal verin_str_slice3(VerinRtHeader* h, VerinVal v, int32_t start, int32_t end);
int32_t verin_str_starts(VerinRtHeader* h, VerinVal s, VerinVal pref);
int32_t verin_str_starts_byte(VerinRtHeader* h, VerinVal s, int32_t ch);
int32_t verin_str_ends(VerinRtHeader* h, VerinVal s, VerinVal suf);
int32_t verin_str_ends_byte(VerinRtHeader* h, VerinVal s, int32_t ch);
int32_t verin_str_char_code(VerinRtHeader* h, VerinVal s, int32_t idx);
int32_t verin_str_single_byte(VerinVal s);
VerinVal verin_str_trim(VerinRtHeader* h, VerinVal s);
VerinVal verin_str_split(VerinRtHeader* h, VerinVal s, VerinVal sep);
VerinVal verin_str_split_byte(VerinRtHeader* h, VerinVal s, int32_t ch);
int32_t verin_str_split_byte_len(VerinRtHeader* h, VerinVal s, int32_t ch);
VerinVal verin_str_lines(VerinRtHeader* h, VerinVal s);
VerinVal verin_str_chars(VerinRtHeader* h, VerinVal s);
VerinVal verin_str_lower(VerinRtHeader* h, VerinVal s);
VerinVal verin_str_upper(VerinRtHeader* h, VerinVal s);
VerinVal verin_str_replace(VerinRtHeader* h, VerinVal s, VerinVal from, VerinVal to);
VerinVal verin_str_before(VerinRtHeader* h, VerinVal s, VerinVal delim);
VerinVal verin_str_after(VerinRtHeader* h, VerinVal s, VerinVal delim);
VerinVal verin_str_uri_encode(VerinRtHeader* h, VerinVal s);
VerinVal verin_str_uri_decode(VerinRtHeader* h, VerinVal s);
int32_t verin_str_is_int(VerinRtHeader* h, VerinVal s);
int32_t verin_str_is_blank(VerinRtHeader* h, VerinVal s);
int32_t verin_str_is_ascii(VerinRtHeader* h, VerinVal s);
int32_t verin_str_eq_nocase(VerinRtHeader* h, VerinVal a, VerinVal b);
int32_t verin_str_find_last(VerinRtHeader* h, VerinVal s, VerinVal sub);
int32_t verin_str_find_last_byte(VerinRtHeader* h, VerinVal s, int32_t ch);
VerinVal verin_str_trim_start(VerinRtHeader* h, VerinVal s);
VerinVal verin_str_trim_end(VerinRtHeader* h, VerinVal s);
VerinVal verin_str_strip_prefix(VerinRtHeader* h, VerinVal s, VerinVal pre);
VerinVal verin_str_strip_suffix(VerinRtHeader* h, VerinVal s, VerinVal suf);
VerinVal verin_str_parse_i64(VerinRtHeader* h, VerinVal s);
VerinVal verin_str_parse_u64(VerinRtHeader* h, VerinVal s);
VerinVal verin_str_parse_f64(VerinRtHeader* h, VerinVal s);
VerinVal verin_str_parse_hex(VerinRtHeader* h, VerinVal s);
VerinVal verin_str_builder_new(VerinRtHeader* h);
VerinVal verin_str_builder_push(VerinRtHeader* h, VerinVal b, VerinVal s);
VerinVal verin_str_builder_push_byte(VerinRtHeader* h, VerinVal b, int32_t ch);
VerinVal verin_str_builder_push_int(VerinRtHeader* h, VerinVal b, double v);
VerinVal verin_str_builder_push_hex(VerinRtHeader* h, VerinVal b, double v);
VerinVal verin_str_builder_push_slice(VerinRtHeader* h, VerinVal b, VerinVal sv, int32_t lo, int32_t hi);
VerinVal verin_str_builder_str(VerinRtHeader* h, VerinVal b);
int32_t verin_str_matches(VerinRtHeader* h, VerinVal s, VerinVal pat);
int32_t verin_str_match_num(VerinRtHeader* h, VerinVal s, int32_t kind);
VERIN_API VerinVal verin_json_encode(VerinRtHeader* h, VerinVal v);
VERIN_API VerinVal verin_json_decode(VerinRtHeader* h, VerinVal s);
VerinVal verin_to_str(VerinRtHeader* h, VerinVal v);
double verin_to_int(VerinVal v);
VerinVal verin_type_of(VerinVal v);

/* Phase 2: SHA-256 journal, transact/sandbox, postpone, and native capabilities */
void verin_sha256_hex(const uint8_t* data, size_t len, char out_hex[65]);
void verin_journal_append(VerinRtHeader* h, const char* kind, int32_t from_state, int32_t to_state, int32_t event_id);
VERIN_API int32_t verin_journal_verify(VerinRtHeader* h);
VERIN_API uint32_t verin_journal_len(VerinRtHeader* h);
void verin_tx_begin(VerinRtHeader* h, int32_t mode, uint64_t machine_bytes);
void verin_tx_commit(VerinRtHeader* h);
void verin_tx_rollback(VerinRtHeader* h, VerinVal reason);
VerinVal verin_tx_end(VerinRtHeader* h, VerinVal val, uint64_t machine_bytes);
int32_t verin_check_propagate(VerinRtHeader* h, VerinVal val, int32_t mode);
void verin_postpone_event(VerinRtHeader* h, int32_t event_id);
int32_t verin_pop_postponed(VerinRtHeader* h, int32_t* out_event_id, VerinVal out_args[8], int32_t* out_argc);
VerinVal verin_cap_call(VerinRtHeader* h, const char* ns, uint32_t ns_len, const char* fn, uint32_t fn_len, VerinVal args_list);

/* Lists & Records (CoW open-addressed hash maps) */
VerinVal verin_list_new(VerinRtHeader* h);
VerinVal verin_list_push(VerinRtHeader* h, VerinVal list, VerinVal item);
VerinVal verin_list_append_local(VerinRtHeader* h, VerinVal list, VerinVal item);
VerinVal verin_list_pop_local(VerinRtHeader* h, VerinVal list);
VerinVal verin_list_extend(VerinRtHeader* h, VerinVal list, VerinVal src);
VerinVal verin_list_slice(VerinRtHeader* h, VerinVal list, int32_t start);
int32_t verin_is_list(VerinVal v);
int32_t verin_iter_len(VerinVal v);
VerinVal verin_iter_get(VerinVal v, int32_t idx);
VerinVal verin_list_join(VerinRtHeader* h, VerinVal list, VerinVal sep);
VerinVal verin_list_reverse(VerinRtHeader* h, VerinVal v);

VerinVal verin_rec_new(VerinRtHeader* h);
VerinVal verin_rec_new_cap(VerinRtHeader* h, uint32_t cap);
VerinVal verin_rec_make2(VerinRtHeader* h, VerinStr* k0, VerinVal v0, VerinStr* k1, VerinVal v1);
VerinVal verin_rec_make3(VerinRtHeader* h, VerinStr* k0, VerinVal v0, VerinStr* k1, VerinVal v1, VerinStr* k2, VerinVal v2);
VerinVal verin_rec_make4(VerinRtHeader* h, VerinStr* k0, VerinVal v0, VerinStr* k1, VerinVal v1, VerinStr* k2, VerinVal v2, VerinStr* k3, VerinVal v3);
VerinVal verin_rec_set_lit(VerinRtHeader* h, VerinVal rec, const char* k, uint32_t klen, VerinVal val);
VerinVal verin_rec_set_sstr(VerinRtHeader* h, VerinVal rec, VerinStr* key, VerinVal val);
VerinVal verin_rec_set_dyn(VerinRtHeader* h, VerinVal rec, VerinVal key, VerinVal val);
VerinVal verin_index_set_dyn(VerinRtHeader* h, VerinVal obj, VerinVal key, int32_t op, VerinVal val);
VerinVal verin_rec_del_dyn(VerinRtHeader* h, VerinVal rec, VerinVal key);
VerinVal verin_rec_merge(VerinRtHeader* h, VerinVal rec, VerinVal src);
int32_t verin_is_record(VerinVal v);
int32_t verin_has_prop_lit(VerinVal obj, const char* k, uint32_t klen);
int32_t verin_has_prop_h(VerinVal obj, const char* k, uint32_t klen, uint32_t hash);
int32_t verin_has_prop_sstr(VerinVal obj, VerinStr* key);
VERIN_API VerinVal verin_get_prop_lit(VerinRtHeader* h, VerinVal obj, const char* k, uint32_t klen);
VerinVal verin_get_prop_h(VerinRtHeader* h, VerinVal obj, const char* k, uint32_t klen, uint32_t hash);
VerinVal verin_get_prop_sstr(VerinRtHeader* h, VerinVal obj, VerinStr* key);
VerinVal verin_get_index(VerinRtHeader* h, VerinVal obj, VerinVal idx);
VerinVal verin_get_index_i32(VerinRtHeader* h, VerinVal obj, int32_t idx);
VerinVal verin_rec_keys(VerinRtHeader* h, VerinVal obj);
VerinVal verin_rec_values(VerinRtHeader* h, VerinVal obj);
VerinVal verin_rec_entries(VerinRtHeader* h, VerinVal obj);

/* Nominal Packed Structs (zero hash table, fixed-offset GEP slots, auto-JSON) */
VerinVal verin_struct_new(VerinRtHeader* h, const VerinStructDesc* desc);
VerinVal verin_struct_clone(VerinRtHeader* h, VerinVal sv);
VerinVal verin_struct_set_sstr(VerinRtHeader* h, VerinVal sv, VerinStr* key, VerinVal val);
int32_t verin_is_struct_desc(VerinVal v, const VerinStructDesc* desc);
VerinVal verin_with_clone(VerinRtHeader* h, VerinVal base);
VerinVal verin_with_set_sstr(VerinRtHeader* h, VerinVal obj, VerinStr* key, VerinVal val);

/* Contiguous Typed Arrays (`i32[]`, `u32[]`, `i64[]`, `f64[]`, `u8[]`/`bytes`, `Struct[]`) & `bytes.builder()` */
VerinVal verin_tbuf_new(VerinRtHeader* h, int32_t elem_kind, int32_t len, int32_t cap, int32_t has_fill, VerinVal fill_val);
VerinVal verin_tbuf_from_str(VerinRtHeader* h, VerinVal sv);
VerinVal verin_tbuf_get_i32(VerinRtHeader* h, VerinVal tv, int32_t idx);
double verin_tbuf_get_f64(VerinVal tv, int32_t idx);
void verin_tbuf_set_i32(VerinRtHeader* h, VerinVal tv, int32_t idx, VerinVal val);
void verin_tbuf_set_f64(VerinVal tv, int32_t idx, double val);
void verin_tbuf_cow_durable(VerinRtHeader* h, VerinVal* slot);
void verin_tbuf_add_i32(VerinRtHeader* h, VerinVal tv, int32_t idx, int32_t op, VerinVal val);
VerinVal verin_tbuf_push(VerinRtHeader* h, VerinVal tv, VerinVal val);
VerinVal verin_tbuf_push_byte(VerinRtHeader* h, VerinVal tv, int32_t b);
VerinVal verin_tbuf_push_endian(VerinRtHeader* h, VerinVal tv, int32_t mode, double val);
VerinVal verin_tbuf_pop(VerinRtHeader* h, VerinVal tv);
void verin_tbuf_swap(VerinVal tv, int32_t i, int32_t j);
void verin_tbuf_fill(VerinRtHeader* h, VerinVal tv, VerinVal val);
VerinVal verin_tbuf_extend(VerinRtHeader* h, VerinVal tv, VerinVal src);
VerinVal verin_tbuf_consume(VerinRtHeader* h, VerinVal tv, int32_t n);
VerinVal verin_tbuf_slice(VerinRtHeader* h, VerinVal tv, int32_t lo, int32_t hi);
double verin_bytes_read_endian(VerinVal tv, int32_t mode, int32_t off);
VerinVal verin_tbuf_to_str(VerinRtHeader* h, VerinVal tv);

/* Forward Scanner `Cursor(input)` */
VerinVal verin_cursor_new(VerinRtHeader* h, VerinVal input);
int32_t verin_cursor_remaining(VerinVal cv);
int32_t verin_cursor_pos(VerinVal cv);
int32_t verin_cursor_len(VerinVal cv);
int32_t verin_cursor_eof(VerinVal cv);
int32_t verin_cursor_peek_byte(VerinVal cv);
int32_t verin_cursor_next_byte(VerinVal cv);
int32_t verin_cursor_skip_ws(VerinVal cv);
int32_t verin_cursor_skip_until(VerinVal cv, int32_t b);
int32_t verin_cursor_eat(VerinVal cv, VerinVal pat);
VerinVal verin_cursor_take_until(VerinRtHeader* h, VerinVal cv, int32_t b);
VerinVal verin_cursor_slice(VerinRtHeader* h, VerinVal cv, int32_t lo, int32_t hi);

/* Polymorphic operators & builtins */
int32_t verin_val_len(VerinVal v);
int32_t verin_val_eq_i32(VerinVal a, VerinVal b);
int32_t verin_val_has(VerinRtHeader* h, VerinVal obj, VerinVal key);
VerinVal verin_bin_op(VerinRtHeader* h, int32_t op, VerinVal a, VerinVal b);
VerinVal verin_un_op(VerinRtHeader* h, int32_t op, VerinVal a);
int32_t verin_in_range(VerinVal v, double start, double end, int32_t inclusive);
VerinVal verin_range_new(VerinRtHeader* h, VerinVal start, VerinVal end, int32_t inclusive);

/* Machine control & zero-alloc emits */
VerinVal verin_event_arg(VerinRtHeader* h, uint32_t idx);
void verin_emit_event(VerinRtHeader* h, const char* port, uint32_t port_len, VerinVal args_list);
void verin_emit0(VerinRtHeader* h, const char* port, uint32_t port_len);
void verin_emit1(VerinRtHeader* h, const char* port, uint32_t port_len, VerinVal a0);
void verin_emit2(VerinRtHeader* h, const char* port, uint32_t port_len, VerinVal a0, VerinVal a1);
void verin_emit3(VerinRtHeader* h, const char* port, uint32_t port_len, VerinVal a0, VerinVal a1, VerinVal a2);
void verin_emit4(VerinRtHeader* h, const char* port, uint32_t port_len, VerinVal a0, VerinVal a1, VerinVal a2, VerinVal a3);
void verin_transition(VerinRtHeader* h, int32_t target_id, VerinVal args_list);
void verin_finish(VerinRtHeader* h, int32_t final_id, VerinVal result);
VerinVal verin_math_call(VerinRtHeader* h, const char* fn, uint32_t fn_len, VerinVal args_list);
VerinVal verin_method_call(VerinRtHeader* h, const char* fn, uint32_t fn_len, VerinVal target, VerinVal args_list);

/* v0.6 S2 Pure Core & Modern Crypto Direct Entrypoints */
VerinVal verin_map_new(VerinRtHeader* h, int32_t cap, int32_t lru_cap);
void verin_map_cow_durable(VerinRtHeader* h, VerinVal* slot);
VerinVal verin_map_peek(VerinRtHeader* h, VerinVal mv, VerinVal kv);
VerinVal verin_map_evict(VerinRtHeader* h, VerinVal mv);
VerinVal verin_bitset_new(VerinRtHeader* h, int32_t nbits);
VerinVal verin_bitset_set(VerinVal bv, int32_t i);
VerinVal verin_bitset_clear(VerinVal bv, int32_t i);
int32_t verin_bitset_test(VerinVal bv, int32_t i);
int32_t verin_bitset_count(VerinVal bv);
int32_t verin_bitset_first_one(VerinVal bv);
int32_t verin_bitset_first_zero(VerinVal bv);
VerinVal verin_bitset_binop(VerinRtHeader* h, VerinVal av, VerinVal bv, int32_t is_or);
int32_t verin_val_count0(VerinVal v);
int32_t verin_bytes_find(VerinRtHeader* h, VerinVal bv, int32_t needle, int32_t from);
int32_t verin_bytes_find_last(VerinRtHeader* h, VerinVal bv, int32_t needle);
int32_t verin_bytes_find_bytes(VerinRtHeader* h, VerinVal bv, VerinVal subv, int32_t from);
int32_t verin_bytes_find_any(VerinRtHeader* h, VerinVal bv, VerinVal setv, int32_t from);
int32_t verin_bytes_count(VerinRtHeader* h, VerinVal bv, int32_t needle);
int32_t verin_bytes_eq(VerinRtHeader* h, VerinVal av, VerinVal bv);
int32_t verin_bytes_cmp(VerinRtHeader* h, VerinVal av, VerinVal bv);
int32_t verin_bytes_starts(VerinRtHeader* h, VerinVal bv, VerinVal pfxv);
int32_t verin_bytes_ends(VerinRtHeader* h, VerinVal bv, VerinVal sfxv);
VerinVal verin_bytes_xor(VerinRtHeader* h, VerinVal bv, VerinVal maskv);
double verin_bytes_crc32(VerinRtHeader* h, VerinVal bv);
double verin_bytes_crc32c(VerinRtHeader* h, VerinVal bv);
double verin_bytes_xxhash32(VerinRtHeader* h, VerinVal bv, uint32_t seed);
int32_t verin_u8_is_digit(int32_t b);
int32_t verin_u8_is_hex(int32_t b);
int32_t verin_u8_is_alpha(int32_t b);
int32_t verin_u8_is_alnum(int32_t b);
int32_t verin_u8_is_ws(int32_t b);
int32_t verin_u8_is_ascii(int32_t b);
VerinVal verin_cursor_take_digits(VerinRtHeader* h, VerinVal cv);
VerinVal verin_cursor_take_ident(VerinRtHeader* h, VerinVal cv);
VerinVal verin_cursor_take_until_any(VerinRtHeader* h, VerinVal cv, VerinVal setv);
int32_t verin_cursor_skip_while_in(VerinRtHeader* h, VerinVal cv, VerinVal setv);
VerinVal verin_cursor_read_u64_dec(VerinVal cv);
VerinVal verin_cursor_read_u64_hex(VerinVal cv);
VerinVal verin_cursor_read_uleb128(VerinVal cv);
VerinVal verin_cursor_read_zigzag(VerinVal cv);
VerinVal verin_cursor_read_bits(VerinVal cv, int32_t nbits);
VerinVal verin_tbuf_push_uleb128(VerinRtHeader* h, VerinVal tv, double val);
VerinVal verin_tbuf_push_zigzag(VerinRtHeader* h, VerinVal tv, double val);
int32_t verin_glob_match(VerinRtHeader* h, VerinVal patv, VerinVal txtv);
VerinVal verin_path_norm(VerinRtHeader* h, VerinVal v);
VerinVal verin_path_dir(VerinRtHeader* h, VerinVal v);
VerinVal verin_path_base(VerinRtHeader* h, VerinVal v);
VerinVal verin_path_ext(VerinRtHeader* h, VerinVal v);
int32_t verin_ip_cidr_has(VerinRtHeader* h, VerinVal cidrv, VerinVal addrv);
int32_t verin_ip_is_loopback(VerinRtHeader* h, VerinVal addrv);
int32_t verin_tbuf_bsearch_val(VerinVal tv, double target);
VerinVal verin_tbuf_heap_push(VerinRtHeader* h, VerinVal tv, VerinVal val);
VerinVal verin_tbuf_heap_pop(VerinRtHeader* h, VerinVal tv);

/* Opaque FFI helpers (save/restore/clone/emits) */
VERIN_API int32_t verin_str_copy_out(VerinVal sv, uint8_t* out_buf, size_t cap, size_t* out_len);
VERIN_API void verin_restore_slot(VerinRtHeader* h, VerinVal* slot, VerinVal val);
VERIN_API VerinVal verin_clone_durable(VerinRtHeader* dst_h, VerinVal v);
VERIN_API VerinVal verin_freeze_shared(VerinRtHeader* h, VerinVal v);
VERIN_API int32_t verin_is_shared(VerinVal v);
VERIN_API void verin_val_release(VerinVal v);
VERIN_API void verin_defer_release(VerinRtHeader* h, VerinVal v);
VERIN_API void verin_rt_clone_header(VerinRtHeader* dst, const VerinRtHeader* src);
VERIN_API uint32_t verin_rt_emit_count(const VerinRtHeader* h);
VERIN_API int32_t verin_rt_emit_json(VerinRtHeader* h, uint8_t* out_buf, size_t cap, size_t* out_len);
VERIN_API void verin_rt_clear_emits(VerinRtHeader* h);
VERIN_API void verin_rt_set_trap_jmp(VerinRtHeader* h, void* jmp_buf_ptr);
VERIN_API const char* verin_rt_trap_msg(const VerinRtHeader* h);

/* Cancellation, deadlines (`within`), and per-machine capability attenuation */
VERIN_API void verin_rt_set_cancel(VerinRtHeader* h, VerinCancelToken* tok);
VERIN_API VerinCancelToken* verin_rt_get_cancel(const VerinRtHeader* h);
VERIN_API void verin_rt_set_cap_attenuation(VerinRtHeader* h, const VerinCapAttenuation* cap);
VERIN_API const VerinCapAttenuation* verin_rt_get_cap_attenuation(const VerinRtHeader* h);
VERIN_API void verin_rt_set_proc_limits(VerinRtHeader* h, uint32_t stderr_tail_bytes, uint32_t kill_grace_ms);
VERIN_API int64_t verin_rt_within_push_ms(VerinRtHeader* h, double timeout_ms);
VERIN_API void verin_rt_within_pop(VerinRtHeader* h, int64_t prev_deadline_ns);

/* POSIX monotonic clock & cancel token lifecycle (implemented in runtime/verin_posix.c) */
VERIN_API void verin_posix_set_args(int argc, char** argv);
VERIN_API int64_t verin_posix_monotonic_ns(void);
VERIN_API int verin_cancel_init(VerinCancelToken* tok, int64_t timeout_ms);
VERIN_API void verin_cancel_trigger(VerinCancelToken* tok, uint32_t reason);
VERIN_API uint32_t verin_cancel_reason(const VerinCancelToken* tok);
VERIN_API void verin_cancel_destroy(VerinCancelToken* tok);

/* Bounded persistent native worker pool (implemented in runtime/verin_pool.c) */
typedef VerinVal (*VerinParTaskFn)(VerinRtHeader* worker_h, void* env, int32_t idx);

typedef struct VerinParBranch {
  const char* name;
  uint32_t name_len;
  VerinParTaskFn fn;
  void* env;
} VerinParBranch;

VERIN_API VerinVal verin_pool_parallel(
  VerinRtHeader* parent_h,
  size_t state_size,
  const uint32_t* val_field_offsets,
  uint32_t num_val_fields,
  const VerinParBranch* branches,
  uint32_t count,
  int32_t max_workers
);

VERIN_API VerinVal verin_pool_race(
  VerinRtHeader* parent_h,
  size_t state_size,
  const uint32_t* val_field_offsets,
  uint32_t num_val_fields,
  const VerinParBranch* branches,
  uint32_t count,
  int32_t max_workers
);

VERIN_API VerinVal verin_pool_par_map(
  VerinRtHeader* parent_h,
  size_t state_size,
  const uint32_t* val_field_offsets,
  uint32_t num_val_fields,
  VerinVal list_v,
  VerinParTaskFn fn,
  void* env,
  int32_t max_workers
);

/* Formatting / debug */
void verin_val_print(VerinVal v);

#ifdef __cplusplus
}
#endif

#endif /* VERIN_RT_H */
