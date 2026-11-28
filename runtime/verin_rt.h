#ifndef STATESCRIPT_RT_H
#define STATESCRIPT_RT_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#if defined(__GNUC__) || defined(__clang__)
#define SS_API __attribute__((visibility("default")))
#else
#define SS_API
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
#define SS_TAG_STRUCT 0xfffd000000000000ULL
#define SS_TAG_TBUF   0xfffe000000000000ULL
#define SS_TAG_CURSOR 0xffff000000000000ULL

#define SS_STR_ASCII   1u
#define SS_STR_ARENA   2u
#define SS_STR_STATIC  4u
#define SS_REC_FLAT    8u
#define SS_REC_INLINE  16u
#define SS_STR_BUILDER 32u
#define SS_TBUF_SLICE  64u
#define SS_TBUF_BITSET 128u
#define SS_REC_MAP     256u
#define SS_REC_LRU     512u

typedef struct SsStr {
  uint32_t rc;
  uint32_t len;
  uint32_t flags;
  uint32_t hash;
  const char* ptr;
} SsStr;

typedef struct SsStrBuilder {
  SsStr base;
  uint32_t cap;
  uint32_t _pad;
} SsStrBuilder;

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

typedef struct SsStructDesc {
  const char* name;
  uint32_t name_len;
  uint32_t nfields;
  const SsStr* const* field_names;
} SsStructDesc;

typedef struct SsStruct {
  uint32_t rc;
  uint32_t flags;
  const SsStructDesc* desc;
  SsVal fields[];
} SsStruct;

typedef enum SsElemKind {
  SS_ELEM_U8   = 0,
  SS_ELEM_I8   = 1,
  SS_ELEM_U16  = 2,
  SS_ELEM_I16  = 3,
  SS_ELEM_U32  = 4,
  SS_ELEM_I32  = 5,
  SS_ELEM_U64  = 6,
  SS_ELEM_I64  = 7,
  SS_ELEM_F32  = 8,
  SS_ELEM_F64  = 9,
  SS_ELEM_BOOL = 10,
  SS_ELEM_VAL  = 11
} SsElemKind;

typedef struct SsTypedBuf {
  uint32_t rc;
  uint32_t len;
  uint32_t cap;
  uint32_t flags;
  uint8_t elem_kind;
  uint8_t elem_size;
  uint16_t _pad;
  uint8_t* data;
} SsTypedBuf;

typedef struct SsCursor {
  const uint8_t* base;
  uint32_t pos;
  uint32_t len;
  uint32_t flags;
} SsCursor;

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

typedef struct SsJournalEntry {
  uint32_t seq;
  int32_t from_state;
  int32_t to_state;
  int32_t event_id;
  char kind[16];
  char prev_hash[65];
  char hash[65];
} SsJournalEntry;

typedef struct SsTxFrame {
  uint8_t mode;      /* 0 = transact, 1 = sandbox */
  uint8_t committed;
  uint8_t failed;
  char error[128];
  uint8_t* saved_durable;
  size_t durable_size;
} SsTxFrame;

typedef struct SsPostponedEvent {
  int32_t event_id;
  uint32_t argc;
  SsVal args[8];
} SsPostponedEvent;

typedef struct SsRtExtra {
  SsJournalEntry* journal;
  uint32_t journal_len;
  uint32_t journal_cap;
  SsTxFrame* tx_stack;
  uint32_t tx_len;
  uint32_t tx_cap;
  SsPostponedEvent* postponed;
  uint32_t postponed_len;
  uint32_t postponed_cap;
  uint64_t rng_state;
  int32_t current_event_id;
} SsRtExtra;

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
  SsRtExtra* extra;           /* 19 (lazy-allocated journal/tx/postpone/rng) */
} SsRtHeader;

/* Runtime lifecycle */
void ss_rt_init(SsRtHeader* h, int32_t initial_state_id, int32_t fuel_limit, uint8_t fast_mode);
SS_API void ss_rt_reset_step(SsRtHeader* h);
void ss_rt_destroy(SsRtHeader* h);

/* Boxing & unboxing */
SS_API SsVal ss_box_f64(double d);
SS_API double ss_unbox_f64(SsVal v);
SS_API int32_t ss_unbox_i32(SsVal v);
SS_API int32_t ss_is_truthy(SsVal v);

/* Traps (cold paths) */
void ss_trap_fuel(SsRtHeader* h) __attribute__((cold, noreturn));
void ss_trap_invariant(SsRtHeader* h, int32_t idx) __attribute__((cold, noreturn));

/* Durable promotion, release & O(1) in-place CoW mutations */
SS_API SsVal ss_promote(SsRtHeader* h, SsVal v);
void ss_store_durable(SsRtHeader* h, SsVal* slot, SsVal v);
void ss_rec_set_durable(SsRtHeader* h, SsVal* slot, SsVal key, SsVal val);
void ss_rec_del_durable(SsRtHeader* h, SsVal* slot, SsVal key);
void ss_list_append_durable(SsRtHeader* h, SsVal* slot, SsVal item);
void ss_list_slice1_durable(SsRtHeader* h, SsVal* slot);
void ss_list_shift_push_durable(SsRtHeader* h, SsVal* slot, SsVal item);
void ss_list_remove_eq_durable(SsRtHeader* h, SsVal* slot, SsVal target);
void ss_list_move_back_durable(SsRtHeader* h, SsVal* slot, SsVal target);

/* Strings (zero-copy slices + SIMD memchr scanning) */
SS_API SsVal ss_str_lit(SsRtHeader* h, const char* ptr, uint32_t len);
SsVal ss_str_concat(SsRtHeader* h, SsVal a, SsVal b);
SsVal ss_str_append_local(SsRtHeader* h, SsVal a, SsVal b);
int32_t ss_str_index_of(SsRtHeader* h, SsVal s, SsVal sub, int32_t from);
int32_t ss_str_index_of_byte(SsRtHeader* h, SsVal s, int32_t ch, int32_t from);
SsVal ss_str_slice2(SsRtHeader* h, SsVal v, int32_t start);
SsVal ss_str_slice3(SsRtHeader* h, SsVal v, int32_t start, int32_t end);
int32_t ss_str_starts(SsRtHeader* h, SsVal s, SsVal pref);
int32_t ss_str_starts_byte(SsRtHeader* h, SsVal s, int32_t ch);
int32_t ss_str_ends(SsRtHeader* h, SsVal s, SsVal suf);
int32_t ss_str_ends_byte(SsRtHeader* h, SsVal s, int32_t ch);
int32_t ss_str_char_code(SsRtHeader* h, SsVal s, int32_t idx);
int32_t ss_str_single_byte(SsVal s);
SsVal ss_str_trim(SsRtHeader* h, SsVal s);
SsVal ss_str_split(SsRtHeader* h, SsVal s, SsVal sep);
SsVal ss_str_lines(SsRtHeader* h, SsVal s);
SsVal ss_str_chars(SsRtHeader* h, SsVal s);
SsVal ss_str_lower(SsRtHeader* h, SsVal s);
SsVal ss_str_upper(SsRtHeader* h, SsVal s);
SsVal ss_str_replace(SsRtHeader* h, SsVal s, SsVal from, SsVal to);
SsVal ss_str_before(SsRtHeader* h, SsVal s, SsVal delim);
SsVal ss_str_after(SsRtHeader* h, SsVal s, SsVal delim);
SsVal ss_str_uri_encode(SsRtHeader* h, SsVal s);
SsVal ss_str_uri_decode(SsRtHeader* h, SsVal s);
int32_t ss_str_is_int(SsRtHeader* h, SsVal s);
int32_t ss_str_is_blank(SsRtHeader* h, SsVal s);
int32_t ss_str_is_ascii(SsRtHeader* h, SsVal s);
int32_t ss_str_eq_nocase(SsRtHeader* h, SsVal a, SsVal b);
int32_t ss_str_find_last(SsRtHeader* h, SsVal s, SsVal sub);
SsVal ss_str_trim_start(SsRtHeader* h, SsVal s);
SsVal ss_str_trim_end(SsRtHeader* h, SsVal s);
SsVal ss_str_strip_prefix(SsRtHeader* h, SsVal s, SsVal pre);
SsVal ss_str_strip_suffix(SsRtHeader* h, SsVal s, SsVal suf);
SsVal ss_str_parse_i64(SsRtHeader* h, SsVal s);
SsVal ss_str_parse_u64(SsRtHeader* h, SsVal s);
SsVal ss_str_parse_f64(SsRtHeader* h, SsVal s);
SsVal ss_str_parse_hex(SsRtHeader* h, SsVal s);
SsVal ss_str_builder_new(SsRtHeader* h);
SsVal ss_str_builder_push(SsRtHeader* h, SsVal b, SsVal s);
SsVal ss_str_builder_push_byte(SsRtHeader* h, SsVal b, int32_t ch);
SsVal ss_str_builder_push_int(SsRtHeader* h, SsVal b, double v);
SsVal ss_str_builder_push_hex(SsRtHeader* h, SsVal b, double v);
SsVal ss_str_builder_str(SsRtHeader* h, SsVal b);
int32_t ss_str_matches(SsRtHeader* h, SsVal s, SsVal pat);
SS_API SsVal ss_json_encode(SsRtHeader* h, SsVal v);
SS_API SsVal ss_json_decode(SsRtHeader* h, SsVal s);
SsVal ss_to_str(SsRtHeader* h, SsVal v);
double ss_to_int(SsVal v);
SsVal ss_type_of(SsVal v);

/* Phase 2: SHA-256 journal, transact/sandbox, postpone, and native capabilities */
void ss_sha256_hex(const uint8_t* data, size_t len, char out_hex[65]);
void ss_journal_append(SsRtHeader* h, const char* kind, int32_t from_state, int32_t to_state, int32_t event_id);
SS_API int32_t ss_journal_verify(SsRtHeader* h);
SS_API uint32_t ss_journal_len(SsRtHeader* h);
void ss_tx_begin(SsRtHeader* h, int32_t mode, uint64_t machine_bytes);
void ss_tx_commit(SsRtHeader* h);
void ss_tx_rollback(SsRtHeader* h, SsVal reason);
SsVal ss_tx_end(SsRtHeader* h, SsVal val, uint64_t machine_bytes);
int32_t ss_check_propagate(SsRtHeader* h, SsVal val, int32_t mode);
void ss_postpone_event(SsRtHeader* h, int32_t event_id);
int32_t ss_pop_postponed(SsRtHeader* h, int32_t* out_event_id, SsVal out_args[8], int32_t* out_argc);
SsVal ss_cap_call(SsRtHeader* h, const char* ns, uint32_t ns_len, const char* fn, uint32_t fn_len, SsVal args_list);

/* Lists & Records (CoW open-addressed hash maps) */
SsVal ss_list_new(SsRtHeader* h);
SsVal ss_list_push(SsRtHeader* h, SsVal list, SsVal item);
SsVal ss_list_append_local(SsRtHeader* h, SsVal list, SsVal item);
SsVal ss_list_extend(SsRtHeader* h, SsVal list, SsVal src);
SsVal ss_list_slice(SsRtHeader* h, SsVal list, int32_t start);
int32_t ss_is_list(SsVal v);
int32_t ss_iter_len(SsVal v);
SsVal ss_iter_get(SsVal v, int32_t idx);
SsVal ss_list_join(SsRtHeader* h, SsVal list, SsVal sep);
SsVal ss_list_reverse(SsRtHeader* h, SsVal v);

SsVal ss_rec_new(SsRtHeader* h);
SsVal ss_rec_new_cap(SsRtHeader* h, uint32_t cap);
SsVal ss_rec_make2(SsRtHeader* h, SsStr* k0, SsVal v0, SsStr* k1, SsVal v1);
SsVal ss_rec_make3(SsRtHeader* h, SsStr* k0, SsVal v0, SsStr* k1, SsVal v1, SsStr* k2, SsVal v2);
SsVal ss_rec_make4(SsRtHeader* h, SsStr* k0, SsVal v0, SsStr* k1, SsVal v1, SsStr* k2, SsVal v2, SsStr* k3, SsVal v3);
SsVal ss_rec_set_lit(SsRtHeader* h, SsVal rec, const char* k, uint32_t klen, SsVal val);
SsVal ss_rec_set_sstr(SsRtHeader* h, SsVal rec, SsStr* key, SsVal val);
SsVal ss_rec_set_dyn(SsRtHeader* h, SsVal rec, SsVal key, SsVal val);
SsVal ss_rec_del_dyn(SsRtHeader* h, SsVal rec, SsVal key);
SsVal ss_rec_merge(SsRtHeader* h, SsVal rec, SsVal src);
int32_t ss_is_record(SsVal v);
int32_t ss_has_prop_lit(SsVal obj, const char* k, uint32_t klen);
int32_t ss_has_prop_h(SsVal obj, const char* k, uint32_t klen, uint32_t hash);
int32_t ss_has_prop_sstr(SsVal obj, SsStr* key);
SS_API SsVal ss_get_prop_lit(SsRtHeader* h, SsVal obj, const char* k, uint32_t klen);
SsVal ss_get_prop_h(SsRtHeader* h, SsVal obj, const char* k, uint32_t klen, uint32_t hash);
SsVal ss_get_prop_sstr(SsRtHeader* h, SsVal obj, SsStr* key);
SsVal ss_get_index(SsRtHeader* h, SsVal obj, SsVal idx);
SsVal ss_get_index_i32(SsRtHeader* h, SsVal obj, int32_t idx);
SsVal ss_rec_keys(SsRtHeader* h, SsVal obj);
SsVal ss_rec_values(SsRtHeader* h, SsVal obj);
SsVal ss_rec_entries(SsRtHeader* h, SsVal obj);

/* Nominal Packed Structs (zero hash table, fixed-offset GEP slots, auto-JSON) */
SsVal ss_struct_new(SsRtHeader* h, const SsStructDesc* desc);
SsVal ss_struct_clone(SsRtHeader* h, SsVal sv);
SsVal ss_struct_set_sstr(SsRtHeader* h, SsVal sv, SsStr* key, SsVal val);
int32_t ss_is_struct_desc(SsVal v, const SsStructDesc* desc);
SsVal ss_with_clone(SsRtHeader* h, SsVal base);
SsVal ss_with_set_sstr(SsRtHeader* h, SsVal obj, SsStr* key, SsVal val);

/* Contiguous Typed Arrays (`i32[]`, `u32[]`, `i64[]`, `f64[]`, `u8[]`/`bytes`, `Struct[]`) & `bytes.builder()` */
SsVal ss_tbuf_new(SsRtHeader* h, int32_t elem_kind, int32_t len, int32_t cap, int32_t has_fill, SsVal fill_val);
SsVal ss_tbuf_from_str(SsRtHeader* h, SsVal sv);
SsVal ss_tbuf_get_i32(SsRtHeader* h, SsVal tv, int32_t idx);
double ss_tbuf_get_f64(SsVal tv, int32_t idx);
void ss_tbuf_set_i32(SsRtHeader* h, SsVal tv, int32_t idx, SsVal val);
void ss_tbuf_set_f64(SsVal tv, int32_t idx, double val);
void ss_tbuf_cow_durable(SsRtHeader* h, SsVal* slot);
void ss_tbuf_add_i32(SsRtHeader* h, SsVal tv, int32_t idx, int32_t op, SsVal val);
SsVal ss_tbuf_push(SsRtHeader* h, SsVal tv, SsVal val);
SsVal ss_tbuf_push_byte(SsRtHeader* h, SsVal tv, int32_t b);
SsVal ss_tbuf_push_endian(SsRtHeader* h, SsVal tv, int32_t mode, double val);
SsVal ss_tbuf_pop(SsRtHeader* h, SsVal tv);
void ss_tbuf_swap(SsVal tv, int32_t i, int32_t j);
void ss_tbuf_fill(SsRtHeader* h, SsVal tv, SsVal val);
SsVal ss_tbuf_extend(SsRtHeader* h, SsVal tv, SsVal src);
SsVal ss_tbuf_consume(SsRtHeader* h, SsVal tv, int32_t n);
SsVal ss_tbuf_slice(SsRtHeader* h, SsVal tv, int32_t lo, int32_t hi);
double ss_bytes_read_endian(SsVal tv, int32_t mode, int32_t off);
SsVal ss_tbuf_to_str(SsRtHeader* h, SsVal tv);

/* Forward Scanner `Cursor(input)` */
SsVal ss_cursor_new(SsRtHeader* h, SsVal input);
int32_t ss_cursor_remaining(SsVal cv);
int32_t ss_cursor_pos(SsVal cv);
int32_t ss_cursor_len(SsVal cv);
int32_t ss_cursor_eof(SsVal cv);
int32_t ss_cursor_peek_byte(SsVal cv);
int32_t ss_cursor_next_byte(SsVal cv);
int32_t ss_cursor_skip_ws(SsVal cv);
int32_t ss_cursor_skip_until(SsVal cv, int32_t b);
int32_t ss_cursor_eat(SsVal cv, SsVal pat);
SsVal ss_cursor_take_until(SsRtHeader* h, SsVal cv, int32_t b);
SsVal ss_cursor_slice(SsRtHeader* h, SsVal cv, int32_t lo, int32_t hi);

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

/* v0.6 S2 Pure Core & Modern Crypto Direct Entrypoints */
SsVal ss_map_new(SsRtHeader* h, int32_t cap, int32_t lru_cap);
void ss_map_cow_durable(SsRtHeader* h, SsVal* slot);
SsVal ss_bitset_new(SsRtHeader* h, int32_t nbits);
int32_t ss_bytes_find(SsRtHeader* h, SsVal bv, int32_t needle, int32_t from);
int32_t ss_bytes_find_last(SsRtHeader* h, SsVal bv, int32_t needle);
int32_t ss_bytes_find_bytes(SsRtHeader* h, SsVal bv, SsVal subv, int32_t from);
int32_t ss_bytes_find_any(SsRtHeader* h, SsVal bv, SsVal setv, int32_t from);
int32_t ss_bytes_count(SsRtHeader* h, SsVal bv, int32_t needle);
int32_t ss_bytes_eq(SsRtHeader* h, SsVal av, SsVal bv);
int32_t ss_bytes_cmp(SsRtHeader* h, SsVal av, SsVal bv);
int32_t ss_bytes_starts(SsRtHeader* h, SsVal bv, SsVal pfxv);
int32_t ss_bytes_ends(SsRtHeader* h, SsVal bv, SsVal sfxv);
SsVal ss_bytes_xor(SsRtHeader* h, SsVal bv, SsVal maskv);
double ss_bytes_crc32(SsRtHeader* h, SsVal bv);
double ss_bytes_crc32c(SsRtHeader* h, SsVal bv);
double ss_bytes_xxhash32(SsRtHeader* h, SsVal bv, uint32_t seed);
int32_t ss_u8_is_digit(int32_t b);
int32_t ss_u8_is_hex(int32_t b);
int32_t ss_u8_is_alpha(int32_t b);
int32_t ss_u8_is_alnum(int32_t b);
int32_t ss_u8_is_ws(int32_t b);
int32_t ss_u8_is_ascii(int32_t b);
SsVal ss_cursor_take_digits(SsRtHeader* h, SsVal cv);
SsVal ss_cursor_take_ident(SsRtHeader* h, SsVal cv);
SsVal ss_cursor_take_until_any(SsRtHeader* h, SsVal cv, SsVal setv);
int32_t ss_cursor_skip_while_in(SsRtHeader* h, SsVal cv, SsVal setv);
SsVal ss_cursor_read_u64_dec(SsVal cv);
SsVal ss_cursor_read_u64_hex(SsVal cv);
SsVal ss_cursor_read_uleb128(SsVal cv);
SsVal ss_cursor_read_zigzag(SsVal cv);
SsVal ss_cursor_read_bits(SsVal cv, int32_t nbits);
SsVal ss_tbuf_push_uleb128(SsRtHeader* h, SsVal tv, double val);
SsVal ss_tbuf_push_zigzag(SsRtHeader* h, SsVal tv, double val);
int32_t ss_glob_match(SsRtHeader* h, SsVal patv, SsVal txtv);
int32_t ss_ip_cidr_has(SsRtHeader* h, SsVal cidrv, SsVal addrv);
int32_t ss_ip_is_loopback(SsRtHeader* h, SsVal addrv);
int32_t ss_tbuf_bsearch_val(SsVal tv, double target);

/* Formatting / debug */
void ss_val_print(SsVal v);

#ifdef __cplusplus
}
#endif

#endif /* STATESCRIPT_RT_H */
