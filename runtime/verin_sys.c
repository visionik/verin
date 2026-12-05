/*
 * Verin Quarantined Native `sys` Capability Runtime (`runtime/verin_sys.c`, #49)
 *
 * Security model:
 *   - NEVER linked into pure Verin binaries (`caps: none`) or WASM builds.
 *   - Compiled and linked ONLY when `--allow-cap sys.ffi` or `--allow-cap sys.mem`
 *     is explicitly granted on native builds.
 *   - Provides minimal C11 support helpers for C string conversion, errno,
 *     aligned allocation, and POSIX mmap/munmap.
 */
#define _POSIX_C_SOURCE 200809L
#if defined(__APPLE__) && !defined(_DARWIN_C_SOURCE)
#define _DARWIN_C_SOURCE 1
#endif

#include "verin_rt.h"

#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#if !defined(_WIN32)
#include <sys/mman.h>
#endif

static VerinVal sys_str_copy(VerinRtHeader* h, const char* s, size_t len) {
  if (!s || len == 0) return verin_str_lit(h, "", 0);
  VerinVal sb = verin_str_builder_new(h);
  sb = verin_str_builder_push(h, sb, verin_str_lit(h, s, (uint32_t)len));
  return verin_str_builder_str(h, sb);
}

static const char* sys_val_bytes(VerinRtHeader* h, VerinVal sv, uint32_t* out_len) {
  if (!verin_is_str(sv)) {
    sv = verin_to_str(h, sv);
  }
  VerinStr* s = verin_as_str(sv);
  *out_len = s->len;
  return s->ptr;
}

static void sys_trap_interior_nul(const char* op) {
  fprintf(stderr, "verin sys.ffi trap: %s: string contains interior NUL byte\n", op);
  abort();
}

/* Stack-first C string prep for `sys.ffi.cstr.with(s, p => ...)`.
 * Copies <= (stack_cap - 1) bytes into caller stack buffer (zero malloc);
 * falls back to malloc for longer strings and writes heap pointer to *out_heap. */
VERIN_API uint8_t* verin_sys_cstr_with_prep(
    VerinRtHeader* h,
    VerinVal sv,
    uint8_t* stack_buf,
    int32_t stack_cap,
    uint8_t** out_heap) {
  uint32_t len = 0;
  const char* ptr = sys_val_bytes(h, sv, &len);
  if (len > 0 && memchr(ptr, '\0', len) != NULL) {
    sys_trap_interior_nul("sys.ffi.cstr.with");
  }
  if (stack_buf != NULL && stack_cap > 0 && len < (uint32_t)stack_cap) {
    if (len > 0) memcpy(stack_buf, ptr, len);
    stack_buf[len] = '\0';
    *out_heap = NULL;
    return stack_buf;
  }
  uint8_t* heap = (uint8_t*)malloc((size_t)len + 1u);
  if (!heap) {
    fprintf(stderr, "verin sys.ffi trap: out of memory allocating C string\n");
    abort();
  }
  if (len > 0) memcpy(heap, ptr, len);
  heap[len] = '\0';
  *out_heap = heap;
  return heap;
}

VERIN_API uint8_t* verin_sys_cstr_alloc(VerinRtHeader* h, VerinVal sv) {
  uint32_t len = 0;
  const char* ptr = sys_val_bytes(h, sv, &len);
  if (len > 0 && memchr(ptr, '\0', len) != NULL) {
    sys_trap_interior_nul("sys.ffi.cstr.alloc");
  }
  uint8_t* heap = (uint8_t*)malloc((size_t)len + 1u);
  if (!heap) {
    fprintf(stderr, "verin sys.ffi trap: out of memory allocating C string\n");
    abort();
  }
  if (len > 0) memcpy(heap, ptr, len);
  heap[len] = '\0';
  return heap;
}

VERIN_API void verin_sys_cstr_free(void* p) {
  free(p);
}

VERIN_API VerinVal verin_sys_cstr_read(VerinRtHeader* h, const char* p, int64_t max_len) {
  if (!p) return VERIN_NULL;
  size_t len = 0;
  if (max_len >= 0) {
    len = strnlen(p, (size_t)max_len);
  } else {
    len = strlen(p);
  }
  return sys_str_copy(h, p, len);
}

VERIN_API VerinVal verin_sys_str_read(VerinRtHeader* h, const char* p, int64_t len) {
  if (!p || len <= 0) return verin_str_lit(h, "", 0);
  return sys_str_copy(h, p, (size_t)len);
}

VERIN_API VerinVal verin_sys_bytes_read(VerinRtHeader* h, const uint8_t* p, int64_t len) {
  if (!p || len <= 0) {
    return verin_tbuf_new_uninit_u8(h, 0, 0);
  }
  int32_t n = (int32_t)len;
  VerinVal tv = verin_tbuf_new_uninit_u8(h, n, n);
  VerinTypedBuf* tb = verin_as_tbuf(tv);
  memcpy(tb->data, p, (size_t)n);
  return tv;
}

VERIN_API int32_t verin_sys_errno(void) {
  return (int32_t)errno;
}

/* Aligned heap allocation for `sys.mem.alloc(size, align:)`. */
VERIN_API void* verin_sys_mem_alloc(int64_t size, int64_t align) {
  if (size <= 0) return NULL;
  size_t sz = (size_t)size;
  if (align <= 1) {
    return calloc(1u, sz);
  }
  size_t al = (size_t)align;
  if (al < sizeof(void*)) al = sizeof(void*);
#if !defined(_WIN32)
  void* ptr = NULL;
  if (posix_memalign(&ptr, al, sz) != 0) return NULL;
  memset(ptr, 0, sz);
  return ptr;
#else
  void* ptr = calloc(1u, sz);
  return ptr;
#endif
}

VERIN_API void verin_sys_mem_free(void* ptr) {
  free(ptr);
}

/* Anonymous POSIX memory mapping for `sys.mem.map(size, prot:, flags:)`.
 * prot bitmask: 1=read, 2=write, 4=exec (matches Verin .r/.w/.rw/.rx/.rwx).
 * flags bitmask: 1=private, 2=shared. */
VERIN_API void* verin_sys_mem_map(int64_t size, int32_t prot_bits, int32_t flag_bits) {
#if !defined(_WIN32)
  if (size <= 0) return NULL;
  int prot = PROT_NONE;
  if (prot_bits & 1) prot |= PROT_READ;
  if (prot_bits & 2) prot |= PROT_WRITE;
  if (prot_bits & 4) prot |= PROT_EXEC;
  int flags = MAP_ANON | ((flag_bits & 2) ? MAP_SHARED : MAP_PRIVATE);
  void* p = mmap(NULL, (size_t)size, prot, flags, -1, 0);
  if (p == MAP_FAILED) return NULL;
  return p;
#else
  (void)prot_bits;
  (void)flag_bits;
  return verin_sys_mem_alloc(size, 4096);
#endif
}

VERIN_API int32_t verin_sys_mem_unmap(void* ptr, int64_t size) {
#if !defined(_WIN32)
  if (!ptr || size <= 0) return 0;
  return (int32_t)munmap(ptr, (size_t)size);
#else
  (void)size;
  free(ptr);
  return 0;
#endif
}
