/*
 * StateScript v0.6 High-Performance Pure Core & Modern Crypto Native C11 Runtime
 * Included by `runtime/verin_rt.c` — zero external library dependencies.
 */

#define verin_hash_bytes fnv1a_32
#define verin_str_view_arena verin_str_lit

/* Helper: extract raw byte pointer + length from VerinVal (bytes/VerinTypedBuf or VerinStr) */
static int verin_val_as_bytes(VerinRtHeader* h, VerinVal v, const uint8_t** out_ptr, uint32_t* out_len) {
  if ((v & VERIN_TAG_MASK) == VERIN_TAG_TBUF) {
    VerinTypedBuf* tb = (VerinTypedBuf*)(uintptr_t)(v & VERIN_PTR_MASK);
    *out_ptr = tb->data;
    *out_len = tb->len * tb->elem_size;
    return 1;
  }
  if ((v & VERIN_TAG_MASK) == VERIN_TAG_STR) {
    VerinStr* s = (VerinStr*)(uintptr_t)(v & VERIN_PTR_MASK);
    *out_ptr = (const uint8_t*)s->ptr;
    *out_len = s->len;
    return 1;
  }
  VerinStr* s = verin_val_to_sstr(h, v);
  *out_ptr = (const uint8_t*)s->ptr;
  *out_len = s->len;
  return 1;
}

static VerinVal verin_make_bytes(VerinRtHeader* h, const uint8_t* src, uint32_t len) {
  VerinVal tv = verin_tbuf_new(h, VERIN_ELEM_U8, (int32_t)len, (int32_t)len, 0, VERIN_NULL);
  VerinTypedBuf* tb = (VerinTypedBuf*)(uintptr_t)(tv & VERIN_PTR_MASK);
  if (len > 0 && src) memcpy(tb->data, src, len);
  return tv;
}

/* `verin_hex_encode_raw`, `verin_rfind_byte_raw`, `verin_scan_nibble8_first`, and
 * `verin_scan_bitmap256_first` are defined in verin_rt.c (AVX2 / SSSE3 / WASM SIMD128) */

/* ============================================================================
 * 1. `bytes.*` — Scanning, Memory Ops, Encodings, & Hardware Checksums
 * ============================================================================ */

int32_t verin_bytes_find(VerinRtHeader* h, VerinVal bv, int32_t needle, int32_t from) {
  const uint8_t* p = NULL; uint32_t n = 0;
  verin_val_as_bytes(h, bv, &p, &n);
  if (from < 0) from = 0;
  uint32_t i = (uint32_t)from;
  if (i >= n) return -1;
#if defined(__wasm_simd128__)
  v128_t vb = wasm_i8x16_splat((int8_t)(needle & 0xff));
  while (i + 16u <= n) {
    uint32_t m = (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(wasm_v128_load(p + i), vb));
    if (m != 0u) return (int32_t)(i + (uint32_t)__builtin_ctz(m));
    i += 16u;
  }
  uint8_t b = (uint8_t)(needle & 0xff);
  for (; i < n; i++) if (p[i] == b) return (int32_t)i;
  return -1;
#else
  const uint8_t* hit = (const uint8_t*)memchr(p + i, needle & 0xff, n - i);
  return hit ? (int32_t)(hit - p) : -1;
#endif
}

int32_t verin_bytes_find_last(VerinRtHeader* h, VerinVal bv, int32_t needle) {
  const uint8_t* p = NULL; uint32_t n = 0;
  verin_val_as_bytes(h, bv, &p, &n);
  return verin_rfind_byte_raw(p, n, (uint8_t)(needle & 0xff));
}

int32_t verin_bytes_find_bytes(VerinRtHeader* h, VerinVal bv, VerinVal subv, int32_t from) {
  const uint8_t* p = NULL; uint32_t n = 0;
  const uint8_t* q = NULL; uint32_t m = 0;
  verin_val_as_bytes(h, bv, &p, &n);
  verin_val_as_bytes(h, subv, &q, &m);
  if (from < 0) from = 0;
  if (m == 0) return (uint32_t)from <= n ? from : -1;
  return verin_simd_memmem(p, n, q, m, (uint32_t)from);
}

int32_t verin_bytes_find_any(VerinRtHeader* h, VerinVal bv, VerinVal setv, int32_t from) {
  const uint8_t* p = NULL; uint32_t n = 0;
  const uint8_t* s = NULL; uint32_t m = 0;
  verin_val_as_bytes(h, bv, &p, &n);
  verin_val_as_bytes(h, setv, &s, &m);
  if (from < 0) from = 0;
  if (m == 0 || (uint32_t)from >= n) return -1;
  uint32_t i = (uint32_t)from;
#if defined(__wasm_simd128__)
  if (m <= 4 && n - i >= 16) {
    v128_t v0 = wasm_i8x16_splat((int8_t)s[0]);
    v128_t v1 = wasm_i8x16_splat((int8_t)s[m > 1 ? 1 : 0]);
    v128_t v2 = wasm_i8x16_splat((int8_t)s[m > 2 ? 2 : 0]);
    v128_t v3 = wasm_i8x16_splat((int8_t)s[m > 3 ? 3 : 0]);
    for (; i + 16 <= n; i += 16) {
      v128_t ch = wasm_v128_load(p + i);
      v128_t eq = wasm_v128_or(
        wasm_v128_or(wasm_i8x16_eq(ch, v0), wasm_i8x16_eq(ch, v1)),
        wasm_v128_or(wasm_i8x16_eq(ch, v2), wasm_i8x16_eq(ch, v3))
      );
      int32_t mask = wasm_i8x16_bitmask(eq);
      if (mask != 0) return (int32_t)(i + (uint32_t)__builtin_ctz((unsigned)mask));
    }
    for (; i < n; i++) {
      uint8_t c = p[i];
      for (uint32_t k = 0; k < m; k++) if (c == s[k]) return (int32_t)i;
    }
    return -1;
  }
#elif defined(__AVX2__)
  if (m <= 4u && n - i >= 32u) {
    __m256i v0 = _mm256_set1_epi8((char)s[0]);
    __m256i v1 = _mm256_set1_epi8((char)s[m > 1u ? 1u : 0u]);
    __m256i v2 = _mm256_set1_epi8((char)s[m > 2u ? 2u : 0u]);
    __m256i v3 = _mm256_set1_epi8((char)s[m > 3u ? 3u : 0u]);
    for (; i + 32u <= n; i += 32u) {
      __m256i ch = _mm256_loadu_si256((const __m256i*)(p + i));
      __m256i eq = _mm256_or_si256(
        _mm256_or_si256(_mm256_cmpeq_epi8(ch, v0), _mm256_cmpeq_epi8(ch, v1)),
        _mm256_or_si256(_mm256_cmpeq_epi8(ch, v2), _mm256_cmpeq_epi8(ch, v3))
      );
      uint32_t mask = (uint32_t)_mm256_movemask_epi8(eq);
      if (mask != 0u) return (int32_t)(i + (uint32_t)__builtin_ctz(mask));
    }
    for (; i < n; i++) {
      uint8_t c = p[i];
      for (uint32_t k = 0; k < m; k++) if (c == s[k]) return (int32_t)i;
    }
    return -1;
  }
#elif defined(__SSE2__)
  if (m <= 4u && n - i >= 16u) {
    __m128i v0 = _mm_set1_epi8((char)s[0]);
    __m128i v1 = _mm_set1_epi8((char)s[m > 1u ? 1u : 0u]);
    __m128i v2 = _mm_set1_epi8((char)s[m > 2u ? 2u : 0u]);
    __m128i v3 = _mm_set1_epi8((char)s[m > 3u ? 3u : 0u]);
    for (; i + 16u <= n; i += 16u) {
      __m128i ch = _mm_loadu_si128((const __m128i*)(p + i));
      __m128i eq = _mm_or_si128(
        _mm_or_si128(_mm_cmpeq_epi8(ch, v0), _mm_cmpeq_epi8(ch, v1)),
        _mm_or_si128(_mm_cmpeq_epi8(ch, v2), _mm_cmpeq_epi8(ch, v3))
      );
      uint32_t mask = (uint32_t)_mm_movemask_epi8(eq);
      if (mask != 0u) return (int32_t)(i + (uint32_t)__builtin_ctz(mask));
    }
    for (; i < n; i++) {
      uint8_t c = p[i];
      for (uint32_t k = 0; k < m; k++) if (c == s[k]) return (int32_t)i;
    }
    return -1;
  }
#endif
#if defined(__AVX2__) || defined(__SSSE3__) || defined(__wasm_simd128__)
  if (m > 4u && m <= 8u) {
    uint32_t hit = verin_scan_nibble8_first(p, i, n, s, m, 1);
    return hit < n ? (int32_t)hit : -1;
  }
#endif
  uint8_t bm[32];
  memset(bm, 0, sizeof(bm));
  for (uint32_t k = 0; k < m; k++) bm[s[k] >> 3] |= (uint8_t)(1u << (s[k] & 7u));
  uint32_t hit = verin_scan_bitmap256_first(p, i, n, bm, 1);
  return hit < n ? (int32_t)hit : -1;
}

int32_t verin_bytes_count(VerinRtHeader* h, VerinVal bv, int32_t needle) {
  const uint8_t* p = NULL; uint32_t n = 0;
  verin_val_as_bytes(h, bv, &p, &n);
  uint8_t b = (uint8_t)(needle & 0xff);
  int32_t c = 0;
  uint32_t i = 0;
#if defined(__wasm_simd128__)
  if (n >= 16) {
    v128_t vb = wasm_i8x16_splat((int8_t)b);
    for (; i + 16 <= n; i += 16) {
      int32_t mask = wasm_i8x16_bitmask(wasm_i8x16_eq(wasm_v128_load(p + i), vb));
      c += __builtin_popcount((unsigned)mask);
    }
  }
#elif defined(__AVX2__)
  if (n >= 32u) {
    __m256i vb = _mm256_set1_epi8((char)b);
    for (; i + 32u <= n; i += 32u) {
      uint32_t mask = (uint32_t)_mm256_movemask_epi8(_mm256_cmpeq_epi8(_mm256_loadu_si256((const __m256i*)(p + i)), vb));
      c += __builtin_popcount(mask);
    }
  }
#elif defined(__SSE2__)
  if (n >= 16u) {
    __m128i vb = _mm_set1_epi8((char)b);
    for (; i + 16u <= n; i += 16u) {
      uint32_t mask = (uint32_t)_mm_movemask_epi8(_mm_cmpeq_epi8(_mm_loadu_si128((const __m128i*)(p + i)), vb));
      c += __builtin_popcount(mask);
    }
  }
#endif
  for (; i < n; i++) c += (p[i] == b);
  return c;
}

int32_t verin_bytes_eq(VerinRtHeader* h, VerinVal av, VerinVal bv) {
  const uint8_t* a = NULL; uint32_t na = 0;
  const uint8_t* b = NULL; uint32_t nb = 0;
  verin_val_as_bytes(h, av, &a, &na);
  verin_val_as_bytes(h, bv, &b, &nb);
  if (na != nb) return 0;
  return na == 0 || memcmp(a, b, na) == 0;
}

int32_t verin_bytes_cmp(VerinRtHeader* h, VerinVal av, VerinVal bv) {
  const uint8_t* a = NULL; uint32_t na = 0;
  const uint8_t* b = NULL; uint32_t nb = 0;
  verin_val_as_bytes(h, av, &a, &na);
  verin_val_as_bytes(h, bv, &b, &nb);
  uint32_t n = na < nb ? na : nb;
  int r = n > 0 ? memcmp(a, b, n) : 0;
  if (r != 0) return r < 0 ? -1 : 1;
  return na < nb ? -1 : (na > nb ? 1 : 0);
}

int32_t verin_bytes_starts(VerinRtHeader* h, VerinVal bv, VerinVal pfxv) {
  const uint8_t* p = NULL; uint32_t n = 0;
  const uint8_t* q = NULL; uint32_t m = 0;
  verin_val_as_bytes(h, bv, &p, &n);
  verin_val_as_bytes(h, pfxv, &q, &m);
  return m <= n && (m == 0 || memcmp(p, q, m) == 0);
}

int32_t verin_bytes_ends(VerinRtHeader* h, VerinVal bv, VerinVal sfxv) {
  const uint8_t* p = NULL; uint32_t n = 0;
  const uint8_t* q = NULL; uint32_t m = 0;
  verin_val_as_bytes(h, bv, &p, &n);
  verin_val_as_bytes(h, sfxv, &q, &m);
  return m <= n && (m == 0 || memcmp(p + (n - m), q, m) == 0);
}

int32_t verin_bytes_copy(VerinRtHeader* h, VerinVal dstv, int32_t dst_off, VerinVal srcv, int32_t src_off, int32_t len) {
  if ((dstv & VERIN_TAG_MASK) != VERIN_TAG_TBUF) return 0;
  VerinTypedBuf* dst = (VerinTypedBuf*)(uintptr_t)(dstv & VERIN_PTR_MASK);
  uint32_t dn = dst->len * dst->elem_size;
  const uint8_t* sp = NULL; uint32_t sn = 0;
  verin_val_as_bytes(h, srcv, &sp, &sn);
  if (dst_off < 0 || src_off < 0 || (uint32_t)dst_off >= dn || (uint32_t)src_off >= sn) return 0;
  uint32_t max_src = sn - (uint32_t)src_off;
  uint32_t max_dst = dn - (uint32_t)dst_off;
  uint32_t n = len < 0 ? max_src : (uint32_t)len;
  if (n > max_src) n = max_src;
  if (n > max_dst) n = max_dst;
  if (n > 0) memmove(dst->data + dst_off, sp + src_off, n);
  return (int32_t)n;
}

VerinVal verin_bytes_xor(VerinRtHeader* h, VerinVal bv, VerinVal maskv) {
  const uint8_t* p = NULL; uint32_t n = 0;
  const uint8_t* m = NULL; uint32_t ml = 0;
  verin_val_as_bytes(h, bv, &p, &n);
  verin_val_as_bytes(h, maskv, &m, &ml);
  VerinVal outv = verin_tbuf_new(h, VERIN_ELEM_U8, (int32_t)n, (int32_t)n, 0, VERIN_NULL);
  VerinTypedBuf* out = (VerinTypedBuf*)(uintptr_t)(outv & VERIN_PTR_MASK);
  if (n == 0) return outv;
  if (ml == 0) { memcpy(out->data, p, n); return outv; }
  if (ml == 1 || ml == 2 || ml == 4 || ml == 8 || ml == 16) {
    /* Fast power-of-2 repeating mask XOR (WebSocket 4-byte mask + 1/2/8/16B keys: 32B/cycle AVX2, 16B/cycle SSE2/WASM!) */
    uint8_t rep[32];
    for (uint32_t k = 0; k < 32u; k++) rep[k] = m[k & (ml - 1u)];
    uint32_t i = 0;
#if defined(__wasm_simd128__)
    v128_t vmk = wasm_v128_load(rep);
    for (; i + 16u <= n; i += 16u) {
      wasm_v128_store(out->data + i, wasm_v128_xor(wasm_v128_load(p + i), vmk));
    }
#elif defined(__AVX2__)
    __m256i vmk = _mm256_loadu_si256((const __m256i*)rep);
    for (; i + 32u <= n; i += 32u) {
      _mm256_storeu_si256((__m256i*)(out->data + i), _mm256_xor_si256(_mm256_loadu_si256((const __m256i*)(p + i)), vmk));
    }
#elif defined(__SSE2__)
    __m128i vmk = _mm_loadu_si128((const __m128i*)rep);
    for (; i + 16u <= n; i += 16u) {
      _mm_storeu_si128((__m128i*)(out->data + i), _mm_xor_si128(_mm_loadu_si128((const __m128i*)(p + i)), vmk));
    }
#endif
    uint64_t mk8;
    memcpy(&mk8, rep, 8);
    if (ml <= 8u) {
      for (; i + 8u <= n; i += 8u) {
        uint64_t v; memcpy(&v, p + i, 8); v ^= mk8; memcpy(out->data + i, &v, 8);
      }
    }
    for (; i < n; i++) out->data[i] = p[i] ^ m[i & (ml - 1u)];
    return outv;
  }
  for (uint32_t i = 0; i < n; i++) out->data[i] = p[i] ^ m[i % ml];
  return outv;
}

static int verin_hex_nib(uint8_t c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

VerinVal verin_bytes_hex_encode(VerinRtHeader* h, VerinVal bv) {
  const uint8_t* p = NULL; uint32_t n = 0;
  verin_val_as_bytes(h, bv, &p, &n);
  char* buf = (char*)verin_arena_alloc(&h->arena, (size_t)n * 2 + 1);
  verin_hex_encode_raw(p, n, buf);
  buf[n * 2] = '\0';
  VerinStr* s = (VerinStr*)verin_arena_alloc(&h->arena, sizeof(VerinStr));
  s->rc = 1; s->len = n * 2; s->flags = VERIN_STR_ASCII | VERIN_STR_ARENA;
  s->hash = 0; s->ptr = buf;
  return verin_tag_ptr(VERIN_TAG_STR, s);
}

VerinVal verin_bytes_hex_decode(VerinRtHeader* h, VerinVal sv) {
  VerinStr* s = verin_val_to_sstr(h, sv);
  if ((s->len & 1u) != 0) return VERIN_NULL;
  uint32_t n = s->len >> 1;
  VerinVal outv = verin_tbuf_new(h, VERIN_ELEM_U8, (int32_t)n, (int32_t)n, 0, VERIN_NULL);
  VerinTypedBuf* out = (VerinTypedBuf*)(uintptr_t)(outv & VERIN_PTR_MASK);
  uint32_t i = 0;
#if defined(__AVX2__)
  if (n >= 32u) {
    __m256i v0m1 = _mm256_set1_epi8('0' - 1);
    __m256i v9p1 = _mm256_set1_epi8('9' + 1);
    __m256i v0 = _mm256_set1_epi8('0');
    __m256i v20 = _mm256_set1_epi8(0x20);
    __m256i vam1 = _mm256_set1_epi8('a' - 1);
    __m256i vfp1 = _mm256_set1_epi8('f' + 1);
    __m256i vaf = _mm256_set1_epi8('a' - 10);
    __m256i mul_nib = _mm256_set1_epi16(0x0110);
    for (; i + 32u <= n; i += 32u) {
      __m256i c0 = _mm256_loadu_si256((const __m256i*)(s->ptr + i * 2u));
      __m256i c1 = _mm256_loadu_si256((const __m256i*)(s->ptr + i * 2u + 32u));
      __m256i d0 = _mm256_and_si256(_mm256_cmpgt_epi8(c0, v0m1), _mm256_cmpgt_epi8(v9p1, c0));
      __m256i l0 = _mm256_or_si256(c0, v20);
      __m256i h0 = _mm256_and_si256(_mm256_cmpgt_epi8(l0, vam1), _mm256_cmpgt_epi8(vfp1, l0));
      __m256i d1 = _mm256_and_si256(_mm256_cmpgt_epi8(c1, v0m1), _mm256_cmpgt_epi8(v9p1, c1));
      __m256i l1 = _mm256_or_si256(c1, v20);
      __m256i h1 = _mm256_and_si256(_mm256_cmpgt_epi8(l1, vam1), _mm256_cmpgt_epi8(vfp1, l1));
      if (__builtin_expect((uint32_t)_mm256_movemask_epi8(_mm256_and_si256(_mm256_or_si256(d0, h0), _mm256_or_si256(d1, h1))) != 0xffffffffu, 0)) {
        return VERIN_NULL;
      }
      __m256i n0 = _mm256_or_si256(_mm256_and_si256(d0, _mm256_sub_epi8(c0, v0)), _mm256_and_si256(h0, _mm256_sub_epi8(l0, vaf)));
      __m256i n1 = _mm256_or_si256(_mm256_and_si256(d1, _mm256_sub_epi8(c1, v0)), _mm256_and_si256(h1, _mm256_sub_epi8(l1, vaf)));
      __m256i p0 = _mm256_maddubs_epi16(n0, mul_nib);
      __m256i p1 = _mm256_maddubs_epi16(n1, mul_nib);
      __m256i packed = _mm256_permute4x64_epi64(_mm256_packus_epi16(p0, p1), 0xD8);
      _mm256_storeu_si256((__m256i*)(out->data + i), packed);
    }
  }
#endif
#if defined(__SSSE3__)
  if (i + 16u <= n) {
  __m128i v0m1 = _mm_set1_epi8('0' - 1);
  __m128i v9p1 = _mm_set1_epi8('9' + 1);
  __m128i v0 = _mm_set1_epi8('0');
  __m128i v20 = _mm_set1_epi8(0x20);
  __m128i vam1 = _mm_set1_epi8('a' - 1);
  __m128i vfp1 = _mm_set1_epi8('f' + 1);
  __m128i vaf = _mm_set1_epi8('a' - 10);
  __m128i mul_nib = _mm_set1_epi16(0x0110); /* [16, 1] per 16-bit pair -> hi*16 + lo */
  for (; i + 16u <= n; i += 16u) {
    __m128i c0 = _mm_loadu_si128((const __m128i*)(s->ptr + i * 2u));
    __m128i c1 = _mm_loadu_si128((const __m128i*)(s->ptr + i * 2u + 16u));
    __m128i d0 = _mm_and_si128(_mm_cmpgt_epi8(c0, v0m1), _mm_cmpgt_epi8(v9p1, c0));
    __m128i l0 = _mm_or_si128(c0, v20);
    __m128i h0 = _mm_and_si128(_mm_cmpgt_epi8(l0, vam1), _mm_cmpgt_epi8(vfp1, l0));
    __m128i d1 = _mm_and_si128(_mm_cmpgt_epi8(c1, v0m1), _mm_cmpgt_epi8(v9p1, c1));
    __m128i l1 = _mm_or_si128(c1, v20);
    __m128i h1 = _mm_and_si128(_mm_cmpgt_epi8(l1, vam1), _mm_cmpgt_epi8(vfp1, l1));
    if (__builtin_expect(_mm_movemask_epi8(_mm_and_si128(_mm_or_si128(d0, h0), _mm_or_si128(d1, h1))) != 0xffff, 0)) {
      return VERIN_NULL;
    }
    __m128i n0 = _mm_or_si128(_mm_and_si128(d0, _mm_sub_epi8(c0, v0)), _mm_and_si128(h0, _mm_sub_epi8(l0, vaf)));
    __m128i n1 = _mm_or_si128(_mm_and_si128(d1, _mm_sub_epi8(c1, v0)), _mm_and_si128(h1, _mm_sub_epi8(l1, vaf)));
    __m128i p0 = _mm_maddubs_epi16(n0, mul_nib);
    __m128i p1 = _mm_maddubs_epi16(n1, mul_nib);
    _mm_storeu_si128((__m128i*)(out->data + i), _mm_packus_epi16(p0, p1));
  }
  }
#elif defined(__wasm_simd128__)
  v128_t v0 = wasm_i8x16_splat('0');
  v128_t v10 = wasm_i8x16_splat(10);
  v128_t v20 = wasm_i8x16_splat(0x20);
  v128_t va = wasm_i8x16_splat('a');
  v128_t v6 = wasm_i8x16_splat(6);
  v128_t vaf = wasm_i8x16_splat('a' - 10);
  for (; i + 8u <= n; i += 8u) {
    v128_t c = wasm_v128_load(s->ptr + i * 2u);
    v128_t d = wasm_u8x16_lt(wasm_i8x16_sub(c, v0), v10);
    v128_t l = wasm_v128_or(c, v20);
    v128_t hx = wasm_u8x16_lt(wasm_i8x16_sub(l, va), v6);
    if (wasm_i8x16_bitmask(wasm_v128_or(d, hx)) != 0xffff) return VERIN_NULL;
    v128_t nib = wasm_v128_or(wasm_v128_and(d, wasm_i8x16_sub(c, v0)), wasm_v128_and(hx, wasm_i8x16_sub(l, vaf)));
    v128_t hi = wasm_i8x16_shuffle(nib, nib, 0,2,4,6,8,10,12,14, 0,0,0,0,0,0,0,0);
    v128_t lo = wasm_i8x16_shuffle(nib, nib, 1,3,5,7,9,11,13,15, 0,0,0,0,0,0,0,0);
    v128_t packed = wasm_v128_or(wasm_i8x16_shl(hi, 4), lo);
    wasm_v128_store64_lane(out->data + i, packed, 0);
  }
#endif
  for (; i < n; i++) {
    int hi = verin_hex_nib((uint8_t)s->ptr[i * 2]);
    int lo = verin_hex_nib((uint8_t)s->ptr[i * 2 + 1]);
    if (hi < 0 || lo < 0) return VERIN_NULL;
    out->data[i] = (uint8_t)((hi << 4) | lo);
  }
  return outv;
}

VerinVal verin_bytes_base64_encode(VerinRtHeader* h, VerinVal bv, int url_safe) {
  const uint8_t* p = NULL; uint32_t n = 0;
  verin_val_as_bytes(h, bv, &p, &n);
  uint32_t max_out = ((n + 2u) / 3u) * 4u;
  char* out = (char*)verin_arena_alloc(&h->arena, (size_t)max_out + 1u);
  uint32_t o = verin_base64_encode_raw(p, n, out, url_safe);
  VerinStr* s = (VerinStr*)verin_arena_alloc(&h->arena, sizeof(VerinStr));
  s->rc = 1; s->len = o; s->flags = VERIN_STR_ASCII | VERIN_STR_ARENA;
  s->hash = 0; s->ptr = out;
  return verin_tag_ptr(VERIN_TAG_STR, s);
}

VerinVal verin_bytes_base64_decode(VerinRtHeader* h, VerinVal sv, int url_safe) {
  VerinStr* s = verin_val_to_sstr(h, sv);
  const char* p = s->ptr; uint32_t n = s->len;
  while (n > 0 && (p[0] == ' ' || p[0] == '\t' || p[0] == '\r' || p[0] == '\n')) { p++; n--; }
  while (n > 0 && (p[n - 1] == ' ' || p[n - 1] == '\t' || p[n - 1] == '\r' || p[n - 1] == '\n')) n--;
  uint32_t max_out = ((n + 3u) / 4u) * 3u;
  VerinVal outv = verin_tbuf_new(h, VERIN_ELEM_U8, 0, (int32_t)(max_out + 16u), 0, VERIN_NULL);
  VerinTypedBuf* out_tb = (VerinTypedBuf*)(uintptr_t)(outv & VERIN_PTR_MASK);
  uint8_t* tmp = out_tb->data;
  uint32_t i = 0, o = 0, acc = 0; int bits = 0;
  verin_base64_decode_simd_prefix(p, n, tmp, url_safe, &i, &o);
  for (; i < n; i++) {
    uint8_t c = (uint8_t)p[i];
    if (c == '=') break;
    int v = -1;
    if (c >= 'A' && c <= 'Z') v = c - 'A';
    else if (c >= 'a' && c <= 'z') v = c - 'a' + 26;
    else if (c >= '0' && c <= '9') v = c - '0' + 52;
    else if (!url_safe && c == '+') v = 62;
    else if (!url_safe && c == '/') v = 63;
    else if (url_safe && c == '-') v = 62;
    else if (url_safe && c == '_') v = 63;
    else return VERIN_NULL;
    acc = (acc << 6) | (uint32_t)v;
    bits += 6;
    if (bits >= 8) { bits -= 8; tmp[o++] = (uint8_t)((acc >> bits) & 0xff); }
  }
  out_tb->len = o;
  return outv;
}

int32_t verin_bytes_utf8_valid(VerinRtHeader* h, VerinVal bv) {
  const uint8_t* p = NULL; uint32_t n = 0;
  verin_val_as_bytes(h, bv, &p, &n);
  uint32_t i = 0;
  while (i < n) {
#if defined(__wasm_simd128__)
    while (i + 16 <= n && wasm_i8x16_bitmask(wasm_v128_load(p + i)) == 0) i += 16;
    if (i >= n) break;
#elif defined(__AVX2__)
    while (i + 32u <= n && _mm256_movemask_epi8(_mm256_loadu_si256((const __m256i*)(p + i))) == 0) i += 32u;
    if (i >= n) break;
#elif defined(__SSE2__)
    while (i + 16u <= n && _mm_movemask_epi8(_mm_loadu_si128((const __m128i*)(p + i))) == 0) i += 16u;
    if (i >= n) break;
#endif
    uint8_t b0 = p[i];
    if (b0 < 0x80) { i++; continue; }
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (i + 1 >= n || (p[i + 1] & 0xc0) != 0x80) return 0;
      i += 2;
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      if (i + 2 >= n) return 0;
      uint8_t b1 = p[i + 1], b2 = p[i + 2];
      if ((b1 & 0xc0) != 0x80 || (b2 & 0xc0) != 0x80) return 0;
      if (b0 == 0xe0 && b1 < 0xa0) return 0;
      if (b0 == 0xed && b1 >= 0xa0) return 0;
      i += 3;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      if (i + 3 >= n) return 0;
      uint8_t b1 = p[i + 1], b2 = p[i + 2], b3 = p[i + 3];
      if ((b1 & 0xc0) != 0x80 || (b2 & 0xc0) != 0x80 || (b3 & 0xc0) != 0x80) return 0;
      if (b0 == 0xf0 && b1 < 0x90) return 0;
      if (b0 == 0xf4 && b1 >= 0x90) return 0;
      i += 4;
    } else return 0;
  }
  return 1;
}

/* Slice-by-4 CRC32 (IEEE) & CRC32C (Castagnoli) */
static uint32_t verin_crc32_tbl[4][256];
static uint32_t verin_crc32c_tbl[4][256];
static int verin_crc_inited = 0;

static void verin_init_crc_tables(void) {
  if (verin_crc_inited) return;
  for (uint32_t i = 0; i < 256; i++) {
    uint32_t c1 = i, c2 = i;
    for (int k = 0; k < 8; k++) {
      c1 = (c1 & 1u) ? (0xedb88320u ^ (c1 >> 1)) : (c1 >> 1);
      c2 = (c2 & 1u) ? (0x82f63b78u ^ (c2 >> 1)) : (c2 >> 1);
    }
    verin_crc32_tbl[0][i] = c1;
    verin_crc32c_tbl[0][i] = c2;
  }
  for (uint32_t i = 0; i < 256; i++) {
    uint32_t c1 = verin_crc32_tbl[0][i], c2 = verin_crc32c_tbl[0][i];
    for (int s = 1; s < 4; s++) {
      c1 = verin_crc32_tbl[0][c1 & 0xff] ^ (c1 >> 8);
      c2 = verin_crc32c_tbl[0][c2 & 0xff] ^ (c2 >> 8);
      verin_crc32_tbl[s][i] = c1;
      verin_crc32c_tbl[s][i] = c2;
    }
  }
  verin_crc_inited = 1;
}

static uint32_t verin_crc32_run(const uint32_t tbl[4][256], const uint8_t* p, uint32_t n) {
  uint32_t c = 0xffffffffu;
  uint32_t i = 0;
  for (; i + 4 <= n; i += 4) {
    uint32_t w; memcpy(&w, p + i, 4);
    c ^= w;
    c = tbl[3][c & 0xff] ^ tbl[2][(c >> 8) & 0xff] ^ tbl[1][(c >> 16) & 0xff] ^ tbl[0][c >> 24];
  }
  for (; i < n; i++) c = tbl[0][(c ^ p[i]) & 0xff] ^ (c >> 8);
  return c ^ 0xffffffffu;
}

#if defined(__PCLMUL__) && defined(__SSE4_1__)
static uint32_t verin_crc32_pclmul(const uint8_t* p, uint32_t n) {
  if (n < 64u) {
    verin_init_crc_tables();
    return verin_crc32_run(verin_crc32_tbl, p, n);
  }
  /* Intel PCLMULQDQ IEEE 802.3 CRC-32 (0xedb88320 reflected) 4x16B folding */
  __m128i x0 = _mm_xor_si128(_mm_loadu_si128((const __m128i*)(p + 0)), _mm_cvtsi32_si128((int)0xffffffffu));
  __m128i x1 = _mm_loadu_si128((const __m128i*)(p + 16));
  __m128i x2 = _mm_loadu_si128((const __m128i*)(p + 32));
  __m128i x3 = _mm_loadu_si128((const __m128i*)(p + 48));
  uint32_t i = 64u;
  const __m128i rk12 = _mm_set_epi64x(0x00000001c6e41596LL, 0x0000000154442bd4LL); /* k2, k1 */
  while (i + 64u <= n) {
    __m128i t0 = _mm_clmulepi64_si128(x0, rk12, 0x00);
    __m128i t1 = _mm_clmulepi64_si128(x1, rk12, 0x00);
    __m128i t2 = _mm_clmulepi64_si128(x2, rk12, 0x00);
    __m128i t3 = _mm_clmulepi64_si128(x3, rk12, 0x00);
    x0 = _mm_xor_si128(_mm_xor_si128(t0, _mm_clmulepi64_si128(x0, rk12, 0x11)), _mm_loadu_si128((const __m128i*)(p + i + 0)));
    x1 = _mm_xor_si128(_mm_xor_si128(t1, _mm_clmulepi64_si128(x1, rk12, 0x11)), _mm_loadu_si128((const __m128i*)(p + i + 16)));
    x2 = _mm_xor_si128(_mm_xor_si128(t2, _mm_clmulepi64_si128(x2, rk12, 0x11)), _mm_loadu_si128((const __m128i*)(p + i + 32)));
    x3 = _mm_xor_si128(_mm_xor_si128(t3, _mm_clmulepi64_si128(x3, rk12, 0x11)), _mm_loadu_si128((const __m128i*)(p + i + 48)));
    i += 64u;
  }
  /* Fold 4 vectors -> 1 vector */
  const __m128i rk34 = _mm_set_epi64x(0x00000000ccaa009eLL, 0x00000001751997d0LL); /* k4, k3 */
  x1 = _mm_xor_si128(_mm_xor_si128(_mm_clmulepi64_si128(x0, rk34, 0x00), _mm_clmulepi64_si128(x0, rk34, 0x11)), x1);
  x2 = _mm_xor_si128(_mm_xor_si128(_mm_clmulepi64_si128(x1, rk34, 0x00), _mm_clmulepi64_si128(x1, rk34, 0x11)), x2);
  x0 = _mm_xor_si128(_mm_xor_si128(_mm_clmulepi64_si128(x2, rk34, 0x00), _mm_clmulepi64_si128(x2, rk34, 0x11)), x3);
  while (i + 16u <= n) {
    x0 = _mm_xor_si128(_mm_xor_si128(_mm_clmulepi64_si128(x0, rk34, 0x00), _mm_clmulepi64_si128(x0, rk34, 0x11)),
                       _mm_loadu_si128((const __m128i*)(p + i)));
    i += 16u;
  }
  /* Fold 128 -> 64 bits */
  __m128i t = _mm_clmulepi64_si128(x0, rk34, 0x10); /* lo64 * k4 */
  x0 = _mm_xor_si128(_mm_srli_si128(x0, 8), t);
  const __m128i mask32 = _mm_set_epi32(0, 0, 0, (int)0xffffffffu);
  const __m128i rk5 = _mm_set_epi64x(0, 0x0000000163cd6124LL);
  x0 = _mm_xor_si128(_mm_srli_si128(x0, 4), _mm_clmulepi64_si128(_mm_and_si128(x0, mask32), rk5, 0x00));
  /* Barrett reduction 64 -> 32 bits */
  const __m128i rbar = _mm_set_epi64x(0x00000001db710641LL, 0x00000001f7011641LL); /* poly, mu */
  __m128i q = _mm_clmulepi64_si128(_mm_and_si128(x0, mask32), rbar, 0x00);
  q = _mm_clmulepi64_si128(_mm_and_si128(q, mask32), rbar, 0x10);
  uint32_t c = (uint32_t)_mm_extract_epi32(_mm_xor_si128(x0, q), 1);
  if (i < n) {
    verin_init_crc_tables();
    for (; i < n; i++) c = verin_crc32_tbl[0][(c ^ p[i]) & 0xff] ^ (c >> 8);
  }
  return c ^ 0xffffffffu;
}
#endif

double verin_bytes_crc32(VerinRtHeader* h, VerinVal bv) {
  const uint8_t* p = NULL; uint32_t n = 0;
  verin_val_as_bytes(h, bv, &p, &n);
#if defined(__PCLMUL__) && defined(__SSE4_1__)
  return (double)verin_crc32_pclmul(p, n);
#else
  verin_init_crc_tables();
  return (double)verin_crc32_run(verin_crc32_tbl, p, n);
#endif
}

#if defined(__ARM_FEATURE_CRC32)
#include <arm_acle.h>
#endif

double verin_bytes_crc32c(VerinRtHeader* h, VerinVal bv) {
  const uint8_t* p = NULL; uint32_t n = 0;
  verin_val_as_bytes(h, bv, &p, &n);
#if defined(__SSE4_2__) && defined(__x86_64__)
  uint64_t c = 0xffffffffULL;
  uint32_t i = 0;
#if defined(__PCLMUL__)
  /* 3-way parallel hardware crc32q (hides 3-cycle crc32q latency) + PCLMULQDQ GF(2) recombine */
  while (i + 3072u <= n) {
    uint64_t c0 = c, c1 = 0, c2 = 0;
    const uint8_t* q = p + i;
    for (uint32_t j = 0; j < 1024u; j += 8u) {
      uint64_t w0, w1, w2;
      memcpy(&w0, q + j, 8);
      memcpy(&w1, q + 1024u + j, 8);
      memcpy(&w2, q + 2048u + j, 8);
      c0 = __builtin_ia32_crc32di(c0, w0);
      c1 = __builtin_ia32_crc32di(c1, w1);
      c2 = __builtin_ia32_crc32di(c2, w2);
    }
    uint64_t p0 = (uint64_t)_mm_cvtsi128_si64(_mm_clmulepi64_si128(_mm_cvtsi32_si128((int)(uint32_t)c0), _mm_cvtsi32_si128((int)0xd07b8be2u), 0x00));
    uint64_t p1 = (uint64_t)_mm_cvtsi128_si64(_mm_clmulepi64_si128(_mm_cvtsi32_si128((int)(uint32_t)c1), _mm_cvtsi32_si128((int)0x0b803b7du), 0x00));
    c = __builtin_ia32_crc32di(0, (p0 ^ p1) << 1) ^ c2;
    i += 3072u;
  }
  while (i + 768u <= n) {
    uint64_t c0 = c, c1 = 0, c2 = 0;
    const uint8_t* q = p + i;
    for (uint32_t j = 0; j < 256u; j += 8u) {
      uint64_t w0, w1, w2;
      memcpy(&w0, q + j, 8);
      memcpy(&w1, q + 256u + j, 8);
      memcpy(&w2, q + 512u + j, 8);
      c0 = __builtin_ia32_crc32di(c0, w0);
      c1 = __builtin_ia32_crc32di(c1, w1);
      c2 = __builtin_ia32_crc32di(c2, w2);
    }
    uint64_t p0 = (uint64_t)_mm_cvtsi128_si64(_mm_clmulepi64_si128(_mm_cvtsi32_si128((int)(uint32_t)c0), _mm_cvtsi32_si128((int)0x6ebf1d86u), 0x00));
    uint64_t p1 = (uint64_t)_mm_cvtsi128_si64(_mm_clmulepi64_si128(_mm_cvtsi32_si128((int)(uint32_t)c1), _mm_cvtsi32_si128((int)0x5cf015c3u), 0x00));
    c = __builtin_ia32_crc32di(0, (p0 ^ p1) << 1) ^ c2;
    i += 768u;
  }
#endif
  for (; i + 8u <= n; i += 8u) { uint64_t w; memcpy(&w, p + i, 8); c = __builtin_ia32_crc32di(c, w); }
  uint32_t c32 = (uint32_t)c;
  for (; i + 4u <= n; i += 4u) { uint32_t w; memcpy(&w, p + i, 4); c32 = __builtin_ia32_crc32si(c32, w); }
  for (; i < n; i++) c32 = __builtin_ia32_crc32qi(c32, p[i]);
  return (double)(c32 ^ 0xffffffffu);
#elif defined(__ARM_FEATURE_CRC32)
  uint32_t c = 0xffffffffu;
  uint32_t i = 0;
  for (; i + 8u <= n; i += 8u) { uint64_t w; memcpy(&w, p + i, 8); c = __crc32cd(c, w); }
  for (; i + 4u <= n; i += 4u) { uint32_t w; memcpy(&w, p + i, 4); c = __crc32cw(c, w); }
  for (; i < n; i++) c = __crc32cb(c, p[i]);
  return (double)(c ^ 0xffffffffu);
#else
  verin_init_crc_tables();
  return (double)verin_crc32_run(verin_crc32c_tbl, p, n);
#endif
}

static inline uint32_t verin_rotl32(uint32_t x, int r) { return (x << r) | (x >> (32 - r)); }
static inline uint64_t verin_rotl64(uint64_t x, int r) { return (x << r) | (x >> (64 - r)); }

double verin_bytes_xxhash32(VerinRtHeader* h, VerinVal bv, uint32_t seed) {
  const uint32_t P1 = 2654435761u, P2 = 2246822519u, P3 = 3266489917u, P4 = 668265263u, P5 = 374761393u;
  const uint8_t* p = NULL; uint32_t n = 0;
  verin_val_as_bytes(h, bv, &p, &n);
  uint32_t i = 0, h32;
  if (n >= 16) {
    uint32_t v1 = seed + P1 + P2, v2 = seed + P2, v3 = seed, v4 = seed - P1;
    while (i + 16 <= n) {
      uint32_t k1, k2, k3, k4;
      memcpy(&k1, p + i, 4); memcpy(&k2, p + i + 4, 4); memcpy(&k3, p + i + 8, 4); memcpy(&k4, p + i + 12, 4);
      i += 16;
      v1 = verin_rotl32(v1 + k1 * P2, 13) * P1;
      v2 = verin_rotl32(v2 + k2 * P2, 13) * P1;
      v3 = verin_rotl32(v3 + k3 * P2, 13) * P1;
      v4 = verin_rotl32(v4 + k4 * P2, 13) * P1;
    }
    h32 = verin_rotl32(v1, 1) + verin_rotl32(v2, 7) + verin_rotl32(v3, 12) + verin_rotl32(v4, 18);
  } else h32 = seed + P5;
  h32 += n;
  while (i + 4 <= n) { uint32_t k; memcpy(&k, p + i, 4); i += 4; h32 = verin_rotl32(h32 + k * P3, 17) * P4; }
  while (i < n) { h32 = verin_rotl32(h32 + p[i++] * P5, 11) * P1; }
  h32 = (h32 ^ (h32 >> 15)) * P2;
  h32 = (h32 ^ (h32 >> 13)) * P3;
  return (double)(h32 ^ (h32 >> 16));
}

static inline uint64_t verin_xxh64_round(uint64_t acc, uint64_t inp) {
  return verin_rotl64(acc + inp * 14029467366897019727ULL, 31) * 11400714785074694791ULL;
}
static inline uint64_t verin_xxh64_merge(uint64_t acc, uint64_t val) {
  return (acc ^ verin_xxh64_round(0, val)) * 11400714785074694791ULL + 9650029242287828579ULL;
}

VerinVal verin_bytes_xxhash64(VerinRtHeader* h, VerinVal bv, uint64_t seed) {
  const uint64_t P1 = 11400714785074694791ULL, P2 = 14029467366897019727ULL, P3 = 1609587929392839161ULL,
                 P4 = 9650029242287828579ULL, P5 = 2870177450012600261ULL;
  const uint8_t* p = NULL; uint32_t n = 0;
  verin_val_as_bytes(h, bv, &p, &n);
  uint32_t i = 0; uint64_t h64;
  if (n >= 32) {
    uint64_t v1 = seed + P1 + P2, v2 = seed + P2, v3 = seed, v4 = seed - P1;
    while (i + 32 <= n) {
      uint64_t k1, k2, k3, k4;
      memcpy(&k1, p + i, 8); memcpy(&k2, p + i + 8, 8); memcpy(&k3, p + i + 16, 8); memcpy(&k4, p + i + 24, 8);
      i += 32;
      v1 = verin_xxh64_round(v1, k1); v2 = verin_xxh64_round(v2, k2);
      v3 = verin_xxh64_round(v3, k3); v4 = verin_xxh64_round(v4, k4);
    }
    h64 = verin_rotl64(v1, 1) + verin_rotl64(v2, 7) + verin_rotl64(v3, 12) + verin_rotl64(v4, 18);
    h64 = verin_xxh64_merge(h64, v1); h64 = verin_xxh64_merge(h64, v2);
    h64 = verin_xxh64_merge(h64, v3); h64 = verin_xxh64_merge(h64, v4);
  } else h64 = seed + P5;
  h64 += (uint64_t)n;
  while (i + 8 <= n) { uint64_t k; memcpy(&k, p + i, 8); i += 8; h64 = verin_rotl64(h64 ^ verin_xxh64_round(0, k), 27) * P1 + P4; }
  if (i + 4 <= n) { uint32_t k; memcpy(&k, p + i, 4); i += 4; h64 = verin_rotl64(h64 ^ ((uint64_t)k * P1), 23) * P2 + P3; }
  while (i < n) { h64 = verin_rotl64(h64 ^ ((uint64_t)p[i++] * P5), 11) * P1; }
  h64 = (h64 ^ (h64 >> 33)) * P2;
  h64 = (h64 ^ (h64 >> 29)) * P3;
  h64 ^= h64 >> 32;
  static const char H[] = "0123456789abcdef";
  char hex[16];
  for (int k = 15; k >= 0; k--) { hex[k] = H[h64 & 0xfu]; h64 >>= 4; }
  return verin_tag_ptr(VERIN_TAG_STR, verin_str_copy_arena(h, hex, 16));
}

/* ============================================================================
 * 2. `crypto.*` — Zero-Dep C11 BLAKE3, SHA-512, HMAC, HKDF, scrypt,
 *    ChaCha20-Poly1305, AES-256-GCM, X25519, & Ed25519
 * ============================================================================ */

/* --- 2a. BLAKE3 --- */
static const uint32_t VERIN_B3_IV[8] = {
  0x6a09e667u, 0xbb67ae85u, 0x3c6ef372u, 0xa54ff53au,
  0x510e527fu, 0x9b05688cu, 0x1f83d9abu, 0x5be0cd19u
};
static const uint8_t VERIN_B3_SCHED[7][16] = {
  { 0, 1, 2, 3, 4, 5, 6, 7, 8, 9,10,11,12,13,14,15 },
  { 2, 6, 3,10, 7, 0, 4,13, 1,11,12, 5, 9,14,15, 8 },
  { 3, 4,10,12,13, 2, 7,14, 6, 5, 9, 0,11,15, 8, 1 },
  {10, 7,12, 9,14, 3,13,15, 4, 0,11, 2, 5, 8, 1, 6 },
  {12,13, 9,11,15,10,14, 8, 7, 2, 5, 3, 0, 1, 6, 4 },
  { 9,14,11, 5, 8,12,15, 1,13, 3, 0,10, 2, 6, 4, 7 },
  {11,15, 5, 0, 1, 9, 8, 6,14,10, 2,12, 3, 4, 7,13 }
};

#if !defined(__SSE2__) && !defined(__wasm_simd128__)
static inline void verin_b3_g(uint32_t s[16], int a, int b, int c, int d, uint32_t mx, uint32_t my) {
  s[a] = s[a] + s[b] + mx; s[d] = verin_rotl32(s[d] ^ s[a], 16);
  s[c] = s[c] + s[d];      s[b] = verin_rotl32(s[b] ^ s[c], 20);
  s[a] = s[a] + s[b] + my; s[d] = verin_rotl32(s[d] ^ s[a], 24);
  s[c] = s[c] + s[d];      s[b] = verin_rotl32(s[b] ^ s[c], 25);
}
#endif

static void verin_b3_compress(const uint32_t cv[8], const uint32_t bw[16], uint64_t counter, uint32_t blen, uint32_t flags, uint32_t out[16]) {
#if defined(__SSE2__)
  __m128i r0 = _mm_loadu_si128((const __m128i*)(cv + 0));
  __m128i r1 = _mm_loadu_si128((const __m128i*)(cv + 4));
  __m128i r2 = _mm_loadu_si128((const __m128i*)VERIN_B3_IV);
  __m128i r3 = _mm_setr_epi32((int)(uint32_t)counter, (int)(uint32_t)(counter >> 32), (int)blen, (int)flags);
#if defined(__SSSE3__)
  const __m128i rotr16 = _mm_setr_epi8(2,3,0,1, 6,7,4,5, 10,11,8,9, 14,15,12,13);
  const __m128i rotr8  = _mm_setr_epi8(1,2,3,0, 5,6,7,4, 9,10,11,8, 13,14,15,12);
#endif
  for (int r = 0; r < 7; r++) {
    const uint8_t* sc = VERIN_B3_SCHED[r];
    __m128i mx = _mm_setr_epi32((int)bw[sc[0]], (int)bw[sc[2]], (int)bw[sc[4]], (int)bw[sc[6]]);
    __m128i my = _mm_setr_epi32((int)bw[sc[1]], (int)bw[sc[3]], (int)bw[sc[5]], (int)bw[sc[7]]);
    /* Column G */
    r0 = _mm_add_epi32(_mm_add_epi32(r0, r1), mx); r3 = _mm_xor_si128(r3, r0);
#if defined(__SSSE3__)
    r3 = _mm_shuffle_epi8(r3, rotr16);
#else
    r3 = _mm_or_si128(_mm_srli_epi32(r3, 16), _mm_slli_epi32(r3, 16));
#endif
    r2 = _mm_add_epi32(r2, r3); r1 = _mm_xor_si128(r1, r2);
    r1 = _mm_or_si128(_mm_srli_epi32(r1, 12), _mm_slli_epi32(r1, 20));
    r0 = _mm_add_epi32(_mm_add_epi32(r0, r1), my); r3 = _mm_xor_si128(r3, r0);
#if defined(__SSSE3__)
    r3 = _mm_shuffle_epi8(r3, rotr8);
#else
    r3 = _mm_or_si128(_mm_srli_epi32(r3, 8), _mm_slli_epi32(r3, 24));
#endif
    r2 = _mm_add_epi32(r2, r3); r1 = _mm_xor_si128(r1, r2);
    r1 = _mm_or_si128(_mm_srli_epi32(r1, 7), _mm_slli_epi32(r1, 25));
    /* Diagonal shift */
    r1 = _mm_shuffle_epi32(r1, _MM_SHUFFLE(0, 3, 2, 1));
    r2 = _mm_shuffle_epi32(r2, _MM_SHUFFLE(1, 0, 3, 2));
    r3 = _mm_shuffle_epi32(r3, _MM_SHUFFLE(2, 1, 0, 3));
    mx = _mm_setr_epi32((int)bw[sc[8]], (int)bw[sc[10]], (int)bw[sc[12]], (int)bw[sc[14]]);
    my = _mm_setr_epi32((int)bw[sc[9]], (int)bw[sc[11]], (int)bw[sc[13]], (int)bw[sc[15]]);
    /* Diagonal G */
    r0 = _mm_add_epi32(_mm_add_epi32(r0, r1), mx); r3 = _mm_xor_si128(r3, r0);
#if defined(__SSSE3__)
    r3 = _mm_shuffle_epi8(r3, rotr16);
#else
    r3 = _mm_or_si128(_mm_srli_epi32(r3, 16), _mm_slli_epi32(r3, 16));
#endif
    r2 = _mm_add_epi32(r2, r3); r1 = _mm_xor_si128(r1, r2);
    r1 = _mm_or_si128(_mm_srli_epi32(r1, 12), _mm_slli_epi32(r1, 20));
    r0 = _mm_add_epi32(_mm_add_epi32(r0, r1), my); r3 = _mm_xor_si128(r3, r0);
#if defined(__SSSE3__)
    r3 = _mm_shuffle_epi8(r3, rotr8);
#else
    r3 = _mm_or_si128(_mm_srli_epi32(r3, 8), _mm_slli_epi32(r3, 24));
#endif
    r2 = _mm_add_epi32(r2, r3); r1 = _mm_xor_si128(r1, r2);
    r1 = _mm_or_si128(_mm_srli_epi32(r1, 7), _mm_slli_epi32(r1, 25));
    /* Undo diagonal shift */
    r1 = _mm_shuffle_epi32(r1, _MM_SHUFFLE(2, 1, 0, 3));
    r2 = _mm_shuffle_epi32(r2, _MM_SHUFFLE(1, 0, 3, 2));
    r3 = _mm_shuffle_epi32(r3, _MM_SHUFFLE(0, 3, 2, 1));
  }
  __m128i cv0 = _mm_loadu_si128((const __m128i*)(cv + 0));
  __m128i cv1 = _mm_loadu_si128((const __m128i*)(cv + 4));
  _mm_storeu_si128((__m128i*)(out + 0),  _mm_xor_si128(r0, r2));
  _mm_storeu_si128((__m128i*)(out + 4),  _mm_xor_si128(r1, r3));
  _mm_storeu_si128((__m128i*)(out + 8),  _mm_xor_si128(r2, cv0));
  _mm_storeu_si128((__m128i*)(out + 12), _mm_xor_si128(r3, cv1));
#elif defined(__wasm_simd128__)
  v128_t r0 = wasm_v128_load(cv + 0);
  v128_t r1 = wasm_v128_load(cv + 4);
  v128_t r2 = wasm_v128_load(VERIN_B3_IV);
  v128_t r3 = wasm_u32x4_make((uint32_t)counter, (uint32_t)(counter >> 32), blen, flags);
  for (int r = 0; r < 7; r++) {
    const uint8_t* sc = VERIN_B3_SCHED[r];
    v128_t mx = wasm_u32x4_make(bw[sc[0]], bw[sc[2]], bw[sc[4]], bw[sc[6]]);
    v128_t my = wasm_u32x4_make(bw[sc[1]], bw[sc[3]], bw[sc[5]], bw[sc[7]]);
    r0 = wasm_i32x4_add(wasm_i32x4_add(r0, r1), mx); r3 = wasm_v128_xor(r3, r0);
    r3 = wasm_v128_or(wasm_u32x4_shr(r3, 16), wasm_i32x4_shl(r3, 16));
    r2 = wasm_i32x4_add(r2, r3); r1 = wasm_v128_xor(r1, r2);
    r1 = wasm_v128_or(wasm_u32x4_shr(r1, 12), wasm_i32x4_shl(r1, 20));
    r0 = wasm_i32x4_add(wasm_i32x4_add(r0, r1), my); r3 = wasm_v128_xor(r3, r0);
    r3 = wasm_v128_or(wasm_u32x4_shr(r3, 8), wasm_i32x4_shl(r3, 24));
    r2 = wasm_i32x4_add(r2, r3); r1 = wasm_v128_xor(r1, r2);
    r1 = wasm_v128_or(wasm_u32x4_shr(r1, 7), wasm_i32x4_shl(r1, 25));
    r1 = wasm_i32x4_shuffle(r1, r1, 1, 2, 3, 0);
    r2 = wasm_i32x4_shuffle(r2, r2, 2, 3, 0, 1);
    r3 = wasm_i32x4_shuffle(r3, r3, 3, 0, 1, 2);
    mx = wasm_u32x4_make(bw[sc[8]], bw[sc[10]], bw[sc[12]], bw[sc[14]]);
    my = wasm_u32x4_make(bw[sc[9]], bw[sc[11]], bw[sc[13]], bw[sc[15]]);
    r0 = wasm_i32x4_add(wasm_i32x4_add(r0, r1), mx); r3 = wasm_v128_xor(r3, r0);
    r3 = wasm_v128_or(wasm_u32x4_shr(r3, 16), wasm_i32x4_shl(r3, 16));
    r2 = wasm_i32x4_add(r2, r3); r1 = wasm_v128_xor(r1, r2);
    r1 = wasm_v128_or(wasm_u32x4_shr(r1, 12), wasm_i32x4_shl(r1, 20));
    r0 = wasm_i32x4_add(wasm_i32x4_add(r0, r1), my); r3 = wasm_v128_xor(r3, r0);
    r3 = wasm_v128_or(wasm_u32x4_shr(r3, 8), wasm_i32x4_shl(r3, 24));
    r2 = wasm_i32x4_add(r2, r3); r1 = wasm_v128_xor(r1, r2);
    r1 = wasm_v128_or(wasm_u32x4_shr(r1, 7), wasm_i32x4_shl(r1, 25));
    r1 = wasm_i32x4_shuffle(r1, r1, 3, 0, 1, 2);
    r2 = wasm_i32x4_shuffle(r2, r2, 2, 3, 0, 1);
    r3 = wasm_i32x4_shuffle(r3, r3, 1, 2, 3, 0);
  }
  wasm_v128_store(out + 0,  wasm_v128_xor(r0, r2));
  wasm_v128_store(out + 4,  wasm_v128_xor(r1, r3));
  wasm_v128_store(out + 8,  wasm_v128_xor(r2, wasm_v128_load(cv + 0)));
  wasm_v128_store(out + 12, wasm_v128_xor(r3, wasm_v128_load(cv + 4)));
#else
  uint32_t s[16];
  memcpy(s, cv, 32);
  memcpy(s + 8, VERIN_B3_IV, 16);
  s[12] = (uint32_t)counter; s[13] = (uint32_t)(counter >> 32);
  s[14] = blen; s[15] = flags;
  for (int r = 0; r < 7; r++) {
    const uint8_t* sc = VERIN_B3_SCHED[r];
    verin_b3_g(s, 0, 4, 8, 12, bw[sc[0]],  bw[sc[1]]);  verin_b3_g(s, 1, 5, 9, 13, bw[sc[2]],  bw[sc[3]]);
    verin_b3_g(s, 2, 6, 10, 14, bw[sc[4]], bw[sc[5]]);  verin_b3_g(s, 3, 7, 11, 15, bw[sc[6]], bw[sc[7]]);
    verin_b3_g(s, 0, 5, 10, 15, bw[sc[8]], bw[sc[9]]);  verin_b3_g(s, 1, 6, 11, 12, bw[sc[10]], bw[sc[11]]);
    verin_b3_g(s, 2, 7, 8, 13, bw[sc[12]], bw[sc[13]]); verin_b3_g(s, 3, 4, 9, 14, bw[sc[14]], bw[sc[15]]);
  }
  for (int i = 0; i < 8; i++) { out[i] = s[i] ^ s[i + 8]; out[i + 8] = s[i + 8] ^ cv[i]; }
#endif
}

#if defined(__AVX2__)
static void verin_b3_hash8_chunks_avx2(const uint8_t* data, uint64_t start_ctr, uint32_t out_cvs[8][8]) {
  __m256i cv[8];
  for (int i = 0; i < 8; i++) cv[i] = _mm256_set1_epi32((int)VERIN_B3_IV[i]);
  const __m256i iv0 = _mm256_set1_epi32((int)VERIN_B3_IV[0]);
  const __m256i iv1 = _mm256_set1_epi32((int)VERIN_B3_IV[1]);
  const __m256i iv2 = _mm256_set1_epi32((int)VERIN_B3_IV[2]);
  const __m256i iv3 = _mm256_set1_epi32((int)VERIN_B3_IV[3]);
  const __m256i rotr16 = _mm256_setr_epi8(
    2,3,0,1, 6,7,4,5, 10,11,8,9, 14,15,12,13,
    2,3,0,1, 6,7,4,5, 10,11,8,9, 14,15,12,13);
  const __m256i rotr8 = _mm256_setr_epi8(
    1,2,3,0, 5,6,7,4, 9,10,11,8, 13,14,15,12,
    1,2,3,0, 5,6,7,4, 9,10,11,8, 13,14,15,12);
  uint32_t clo[8], chi[8];
  for (int j = 0; j < 8; j++) {
    uint64_t c = start_ctr + (uint64_t)j;
    clo[j] = (uint32_t)c; chi[j] = (uint32_t)(c >> 32);
  }
  const __m256i v_clo = _mm256_loadu_si256((const __m256i*)clo);
  const __m256i v_chi = _mm256_loadu_si256((const __m256i*)chi);
  const __m256i v_blen = _mm256_set1_epi32(64);
  #define VERIN_B3_G8(a, b, c, d, mx, my) do { \
    v[a] = _mm256_add_epi32(_mm256_add_epi32(v[a], v[b]), mx); \
    v[d] = _mm256_shuffle_epi8(_mm256_xor_si256(v[d], v[a]), rotr16); \
    v[c] = _mm256_add_epi32(v[c], v[d]); \
    v[b] = _mm256_xor_si256(v[b], v[c]); \
    v[b] = _mm256_or_si256(_mm256_srli_epi32(v[b], 12), _mm256_slli_epi32(v[b], 20)); \
    v[a] = _mm256_add_epi32(_mm256_add_epi32(v[a], v[b]), my); \
    v[d] = _mm256_shuffle_epi8(_mm256_xor_si256(v[d], v[a]), rotr8); \
    v[c] = _mm256_add_epi32(v[c], v[d]); \
    v[b] = _mm256_xor_si256(v[b], v[c]); \
    v[b] = _mm256_or_si256(_mm256_srli_epi32(v[b], 7), _mm256_slli_epi32(v[b], 25)); \
  } while (0)
  for (int blk = 0; blk < 16; blk++) {
    __m256i m[16];
    for (int g = 0; g < 16; g += 4) {
      size_t off = (size_t)blk * 64u + (size_t)g * 4u;
      __m256i t0 = _mm256_set_m128i(_mm_loadu_si128((const __m128i*)(data + 4*1024 + off)), _mm_loadu_si128((const __m128i*)(data + 0*1024 + off)));
      __m256i t1 = _mm256_set_m128i(_mm_loadu_si128((const __m128i*)(data + 5*1024 + off)), _mm_loadu_si128((const __m128i*)(data + 1*1024 + off)));
      __m256i t2 = _mm256_set_m128i(_mm_loadu_si128((const __m128i*)(data + 6*1024 + off)), _mm_loadu_si128((const __m128i*)(data + 2*1024 + off)));
      __m256i t3 = _mm256_set_m128i(_mm_loadu_si128((const __m128i*)(data + 7*1024 + off)), _mm_loadu_si128((const __m128i*)(data + 3*1024 + off)));
      __m256i u0 = _mm256_unpacklo_epi32(t0, t1);
      __m256i u1 = _mm256_unpackhi_epi32(t0, t1);
      __m256i u2 = _mm256_unpacklo_epi32(t2, t3);
      __m256i u3 = _mm256_unpackhi_epi32(t2, t3);
      m[g + 0] = _mm256_unpacklo_epi64(u0, u2);
      m[g + 1] = _mm256_unpackhi_epi64(u0, u2);
      m[g + 2] = _mm256_unpacklo_epi64(u1, u3);
      m[g + 3] = _mm256_unpackhi_epi64(u1, u3);
    }
    __m256i v[16];
    for (int i = 0; i < 8; i++) v[i] = cv[i];
    v[8] = iv0; v[9] = iv1; v[10] = iv2; v[11] = iv3;
    v[12] = v_clo; v[13] = v_chi; v[14] = v_blen;
    v[15] = _mm256_set1_epi32((blk == 0 ? 1 : 0) | (blk == 15 ? 2 : 0));
    for (int r = 0; r < 7; r++) {
      const uint8_t* sc = VERIN_B3_SCHED[r];
      VERIN_B3_G8(0, 4,  8, 12, m[sc[0]],  m[sc[1]]);
      VERIN_B3_G8(1, 5,  9, 13, m[sc[2]],  m[sc[3]]);
      VERIN_B3_G8(2, 6, 10, 14, m[sc[4]],  m[sc[5]]);
      VERIN_B3_G8(3, 7, 11, 15, m[sc[6]],  m[sc[7]]);
      VERIN_B3_G8(0, 5, 10, 15, m[sc[8]],  m[sc[9]]);
      VERIN_B3_G8(1, 6, 11, 12, m[sc[10]], m[sc[11]]);
      VERIN_B3_G8(2, 7,  8, 13, m[sc[12]], m[sc[13]]);
      VERIN_B3_G8(3, 4,  9, 14, m[sc[14]], m[sc[15]]);
    }
    for (int i = 0; i < 8; i++) cv[i] = _mm256_xor_si256(v[i], v[i + 8]);
  }
  #undef VERIN_B3_G8
  /* Transpose cv[0..7] -> out_cvs[chunk 0..7][word 0..7] */
  for (int g = 0; g < 8; g += 4) {
    __m256i u0 = _mm256_unpacklo_epi32(cv[g + 0], cv[g + 1]);
    __m256i u1 = _mm256_unpackhi_epi32(cv[g + 0], cv[g + 1]);
    __m256i u2 = _mm256_unpacklo_epi32(cv[g + 2], cv[g + 3]);
    __m256i u3 = _mm256_unpackhi_epi32(cv[g + 2], cv[g + 3]);
    __m256i r0 = _mm256_unpacklo_epi64(u0, u2);
    __m256i r1 = _mm256_unpackhi_epi64(u0, u2);
    __m256i r2 = _mm256_unpacklo_epi64(u1, u3);
    __m256i r3 = _mm256_unpackhi_epi64(u1, u3);
    _mm_storeu_si128((__m128i*)(out_cvs[0] + g), _mm256_castsi256_si128(r0));
    _mm_storeu_si128((__m128i*)(out_cvs[1] + g), _mm256_castsi256_si128(r1));
    _mm_storeu_si128((__m128i*)(out_cvs[2] + g), _mm256_castsi256_si128(r2));
    _mm_storeu_si128((__m128i*)(out_cvs[3] + g), _mm256_castsi256_si128(r3));
    _mm_storeu_si128((__m128i*)(out_cvs[4] + g), _mm256_extracti128_si256(r0, 1));
    _mm_storeu_si128((__m128i*)(out_cvs[5] + g), _mm256_extracti128_si256(r1, 1));
    _mm_storeu_si128((__m128i*)(out_cvs[6] + g), _mm256_extracti128_si256(r2, 1));
    _mm_storeu_si128((__m128i*)(out_cvs[7] + g), _mm256_extracti128_si256(r3, 1));
  }
}
#endif

static void verin_blake3_raw(const uint8_t* data, size_t len, uint8_t out[32]) {
  uint32_t stack[54][8];
  int sp = 0;
  uint32_t final_w[16];
  if (len == 0) {
    uint32_t bw[16] = {0};
    verin_b3_compress(VERIN_B3_IV, bw, 0, 0, 1u | 2u | 8u, final_w);
  } else {
    int has_final = 0;
    size_t pos = 0; uint64_t chunk_idx = 0;
#if defined(__AVX2__)
    /* Fast 8-way AVX2 batch for full 8 KB (8-chunk) groups */
    while (pos + 8192 <= len) {
      uint32_t cvs[8][8];
      verin_b3_hash8_chunks_avx2(data + pos, chunk_idx, cvs);
      pos += 8192;
      for (int j = 0; j < 8; j++) {
        uint32_t cv[8]; memcpy(cv, cvs[j], 32);
        int is_last_chunk = (pos == len && j == 7);
        if (!is_last_chunk) {
          uint64_t tc = chunk_idx + 1;
          while ((tc & 1ULL) == 0) {
            uint32_t bw[16], res[16];
            memcpy(bw, stack[--sp], 32); memcpy(bw + 8, cv, 32);
            verin_b3_compress(VERIN_B3_IV, bw, 0, 64, 4u, res);
            memcpy(cv, res, 32); tc >>= 1;
          }
          memcpy(stack[sp++], cv, 32);
        } else {
          while (sp > 1) {
            uint32_t bw[16], res[16];
            memcpy(bw, stack[--sp], 32); memcpy(bw + 8, cv, 32);
            verin_b3_compress(VERIN_B3_IV, bw, 0, 64, 4u, res);
            memcpy(cv, res, 32);
          }
          uint32_t bw[16];
          memcpy(bw, stack[--sp], 32); memcpy(bw + 8, cv, 32);
          verin_b3_compress(VERIN_B3_IV, bw, 0, 64, 4u | 8u, final_w);
          has_final = 1;
        }
        chunk_idx++;
      }
    }
#endif
    while (pos < len) {
      size_t clen = (len - pos) < 1024 ? (len - pos) : 1024;
      int is_last_chunk = (pos + clen == len);
      uint32_t cv[8]; memcpy(cv, VERIN_B3_IV, 32);
      size_t boff = 0; int bcnt = 0;
      while (boff < clen) {
        size_t blen = (clen - boff) < 64 ? (clen - boff) : 64;
        int is_last_blk = (boff + blen == clen);
        uint32_t bw[16];
        if (blen == 64) {
          memcpy(bw, data + pos + boff, 64);
        } else {
          uint8_t blk[64]; memset(blk, 0, 64); memcpy(blk, data + pos + boff, blen);
          memcpy(bw, blk, 64);
        }
        uint32_t fl = (bcnt == 0 ? 1u : 0u) | (is_last_blk ? 2u : 0u);
        uint32_t res[16];
        if (is_last_chunk && is_last_blk && sp == 0) {
          verin_b3_compress(cv, bw, chunk_idx, (uint32_t)blen, fl | 8u, final_w);
          has_final = 1;
        } else {
          verin_b3_compress(cv, bw, chunk_idx, (uint32_t)blen, fl, res);
          memcpy(cv, res, 32);
        }
        boff += blen; bcnt++;
      }
      pos += clen;
      if (!has_final) {
        if (!is_last_chunk) {
          uint64_t tc = chunk_idx + 1;
          while ((tc & 1ULL) == 0) {
            uint32_t bw[16], res[16];
            memcpy(bw, stack[--sp], 32); memcpy(bw + 8, cv, 32);
            verin_b3_compress(VERIN_B3_IV, bw, 0, 64, 4u, res);
            memcpy(cv, res, 32); tc >>= 1;
          }
          memcpy(stack[sp++], cv, 32);
        } else {
          while (sp > 1) {
            uint32_t bw[16], res[16];
            memcpy(bw, stack[--sp], 32); memcpy(bw + 8, cv, 32);
            verin_b3_compress(VERIN_B3_IV, bw, 0, 64, 4u, res);
            memcpy(cv, res, 32);
          }
          uint32_t bw[16];
          memcpy(bw, stack[--sp], 32); memcpy(bw + 8, cv, 32);
          verin_b3_compress(VERIN_B3_IV, bw, 0, 64, 4u | 8u, final_w);
          has_final = 1;
        }
      }
      chunk_idx++;
    }
  }
  memcpy(out, final_w, 32);
}

/* --- 2b. SHA-512 & HMAC-SHA512 --- */
static const uint64_t VERIN_SHA512_K[80] = {
  0x428a2f98d728ae22ULL,0x7137449123ef65cdULL,0xb5c0fbcfec4d3b2fULL,0xe9b5dba58189dbbcULL,
  0x3956c25bf348b538ULL,0x59f111f1b605d019ULL,0x923f82a4af194f9bULL,0xab1c5ed5da6d8118ULL,
  0xd807aa98a3030242ULL,0x12835b0145706fbeULL,0x243185be4ee4b28cULL,0x550c7dc3d5ffb4e2ULL,
  0x72be5d74f27b896fULL,0x80deb1fe3b1696b1ULL,0x9bdc06a725c71235ULL,0xc19bf174cf692694ULL,
  0xe49b69c19ef14ad2ULL,0xefbe4786384f25e3ULL,0x0fc19dc68b8cd5b5ULL,0x240ca1cc77ac9c65ULL,
  0x2de92c6f592b0275ULL,0x4a7484aa6ea6e483ULL,0x5cb0a9dcbd41fbd4ULL,0x76f988da831153b5ULL,
  0x983e5152ee66dfabULL,0xa831c66d2db43210ULL,0xb00327c898fb213fULL,0xbf597fc7beef0ee4ULL,
  0xc6e00bf33da88fc2ULL,0xd5a79147930aa725ULL,0x06ca6351e003826fULL,0x142929670a0e6e70ULL,
  0x27b70a8546d22ffcULL,0x2e1b21385c26c926ULL,0x4d2c6dfc5ac42aedULL,0x53380d139d95b3dfULL,
  0x650a73548baf63deULL,0x766a0abb3c77b2a8ULL,0x81c2c92e47edaee6ULL,0x92722c851482353bULL,
  0xa2bfe8a14cf10364ULL,0xa81a664bbc423001ULL,0xc24b8b70d0f89791ULL,0xc76c51a30654be30ULL,
  0xd192e819d6ef5218ULL,0xd69906245565a910ULL,0xf40e35855771202aULL,0x106aa07032bbd1b8ULL,
  0x19a4c116b8d2d0c8ULL,0x1e376c085141ab53ULL,0x2748774cdf8eeb99ULL,0x34b0bcb5e19b48a8ULL,
  0x391c0cb3c5c95a63ULL,0x4ed8aa4ae3418acbULL,0x5b9cca4f7763e373ULL,0x682e6ff3d6b2b8a3ULL,
  0x748f82ee5defb2fcULL,0x78a5636f43172f60ULL,0x84c87814a1f0ab72ULL,0x8cc702081a6439ecULL,
  0x90befffa23631e28ULL,0xa4506cebde82bde9ULL,0xbef9a3f7b2c67915ULL,0xc67178f2e372532bULL,
  0xca273eceea26619cULL,0xd186b8c721c0c207ULL,0xeada7dd6cde0eb1eULL,0xf57d4f7fee6ed178ULL,
  0x06f067aa72176fbaULL,0x0a637dc5a2c898a6ULL,0x113f9804bef90daeULL,0x1b710b35131c471bULL,
  0x28db77f523047d84ULL,0x32caab7b40c72493ULL,0x3c9ebe0a15c9bebcULL,0x431d67c49c100d4cULL,
  0x4cc5d4becb3e42b6ULL,0x597f299cfc657e2aULL,0x5fcb6fab3ad6faecULL,0x6c44198c4a475817ULL
};

static inline uint64_t verin_rotr64(uint64_t x, int r) { return (x >> r) | (x << (64 - r)); }

static void verin_sha512_block(uint64_t H[8], const uint8_t b[128]) {
  uint64_t w[80];
  uint64_t wk[80];
#if defined(__AVX2__)
  {
    const __m256i bswap = _mm256_setr_epi8(
      7,6,5,4,3,2,1,0, 15,14,13,12,11,10,9,8,
      7,6,5,4,3,2,1,0, 15,14,13,12,11,10,9,8
    );
    for (int i = 0; i < 16; i += 4) {
      __m256i v = _mm256_shuffle_epi8(_mm256_loadu_si256((const __m256i*)(b + i * 8)), bswap);
      _mm256_storeu_si256((__m256i*)(w + i), v);
      _mm256_storeu_si256((__m256i*)(wk + i), _mm256_add_epi64(v, _mm256_loadu_si256((const __m256i*)(VERIN_SHA512_K + i))));
    }
    for (int i = 16; i < 80; i += 4) {
      __m256i v16 = _mm256_loadu_si256((const __m256i*)(w + i - 16));
      __m256i v15 = _mm256_loadu_si256((const __m256i*)(w + i - 15));
      __m256i v7  = _mm256_loadu_si256((const __m256i*)(w + i - 7));
      __m256i s0 = _mm256_xor_si256(
        _mm256_xor_si256(
          _mm256_or_si256(_mm256_srli_epi64(v15, 1), _mm256_slli_epi64(v15, 63)),
          _mm256_or_si256(_mm256_srli_epi64(v15, 8), _mm256_slli_epi64(v15, 56))
        ),
        _mm256_srli_epi64(v15, 7)
      );
      __m256i base = _mm256_add_epi64(_mm256_add_epi64(v16, s0), v7);
      __m128i lo_base = _mm256_castsi256_si128(base);
      __m128i hi_base = _mm256_extracti128_si256(base, 1);

      __m128i v2a = _mm_loadu_si128((const __m128i*)(w + i - 2));
      __m128i s1a = _mm_xor_si128(
        _mm_xor_si128(
          _mm_or_si128(_mm_srli_epi64(v2a, 19), _mm_slli_epi64(v2a, 45)),
          _mm_or_si128(_mm_srli_epi64(v2a, 61), _mm_slli_epi64(v2a, 3))
        ),
        _mm_srli_epi64(v2a, 6)
      );
      __m128i w_lo = _mm_add_epi64(lo_base, s1a);
      _mm_storeu_si128((__m128i*)(w + i), w_lo);

      __m128i s1b = _mm_xor_si128(
        _mm_xor_si128(
          _mm_or_si128(_mm_srli_epi64(w_lo, 19), _mm_slli_epi64(w_lo, 45)),
          _mm_or_si128(_mm_srli_epi64(w_lo, 61), _mm_slli_epi64(w_lo, 3))
        ),
        _mm_srli_epi64(w_lo, 6)
      );
      __m128i w_hi = _mm_add_epi64(hi_base, s1b);
      _mm_storeu_si128((__m128i*)(w + i + 2), w_hi);

      __m256i w4 = _mm256_inserti128_si256(_mm256_castsi128_si256(w_lo), w_hi, 1);
      _mm256_storeu_si256((__m256i*)(wk + i), _mm256_add_epi64(w4, _mm256_loadu_si256((const __m256i*)(VERIN_SHA512_K + i))));
    }
  }
#else
  for (int i = 0; i < 16; i++) {
    w[i] = ((uint64_t)b[i*8]<<56)|((uint64_t)b[i*8+1]<<48)|((uint64_t)b[i*8+2]<<40)|((uint64_t)b[i*8+3]<<32)|
           ((uint64_t)b[i*8+4]<<24)|((uint64_t)b[i*8+5]<<16)|((uint64_t)b[i*8+6]<<8)|(uint64_t)b[i*8+7];
    wk[i] = w[i] + VERIN_SHA512_K[i];
  }
  for (int i = 16; i < 80; i++) {
    uint64_t s0 = verin_rotr64(w[i-15], 1) ^ verin_rotr64(w[i-15], 8) ^ (w[i-15] >> 7);
    uint64_t s1 = verin_rotr64(w[i-2], 19) ^ verin_rotr64(w[i-2], 61) ^ (w[i-2] >> 6);
    w[i] = w[i-16] + s0 + w[i-7] + s1;
    wk[i] = w[i] + VERIN_SHA512_K[i];
  }
#endif
  uint64_t a=H[0],b0=H[1],c=H[2],d=H[3],e=H[4],f=H[5],g=H[6],h=H[7];
#define VERIN_SHA512_RND(A,B,C,D,E,F,G,H_,WK) do { \
    uint64_t S1 = verin_rotr64((E),14) ^ verin_rotr64((E),18) ^ verin_rotr64((E),41); \
    uint64_t ch = (((F) ^ (G)) & (E)) ^ (G); \
    uint64_t t1 = (H_) + S1 + ch + (WK); \
    uint64_t S0 = verin_rotr64((A),28) ^ verin_rotr64((A),34) ^ verin_rotr64((A),39); \
    uint64_t maj = ((A) & (B)) | ((C) & ((A) | (B))); \
    (D) += t1; \
    (H_) = t1 + S0 + maj; \
  } while (0)
  for (int i = 0; i < 80; i += 8) {
    VERIN_SHA512_RND(a, b0, c, d, e, f, g, h, wk[i + 0]);
    VERIN_SHA512_RND(h, a, b0, c, d, e, f, g, wk[i + 1]);
    VERIN_SHA512_RND(g, h, a, b0, c, d, e, f, wk[i + 2]);
    VERIN_SHA512_RND(f, g, h, a, b0, c, d, e, wk[i + 3]);
    VERIN_SHA512_RND(e, f, g, h, a, b0, c, d, wk[i + 4]);
    VERIN_SHA512_RND(d, e, f, g, h, a, b0, c, wk[i + 5]);
    VERIN_SHA512_RND(c, d, e, f, g, h, a, b0, wk[i + 6]);
    VERIN_SHA512_RND(b0, c, d, e, f, g, h, a, wk[i + 7]);
  }
#undef VERIN_SHA512_RND
  H[0]+=a; H[1]+=b0; H[2]+=c; H[3]+=d; H[4]+=e; H[5]+=f; H[6]+=g; H[7]+=h;
}

static void verin_sha512_raw(const uint8_t* data, size_t len, uint8_t out[64]) {
  uint64_t H[8] = {
    0x6a09e667f3bcc908ULL,0xbb67ae8584caa73bULL,0x3c6ef372fe94f82bULL,0xa54ff53a5f1d36f1ULL,
    0x510e527fade682d1ULL,0x9b05688c2b3e6c1fULL,0x1f83d9abfb41bd6bULL,0x5be0cd19137e2179ULL
  };
  size_t pos = 0;
  while (pos + 128 <= len) { verin_sha512_block(H, data + pos); pos += 128; }
  uint8_t tail[256]; memset(tail, 0, sizeof(tail));
  size_t rem = len - pos;
  if (rem > 0) memcpy(tail, data + pos, rem);
  tail[rem] = 0x80;
  size_t total_blocks = (rem + 1 + 16 <= 128) ? 128 : 256;
  uint64_t bits_lo = (uint64_t)len * 8ULL;
  uint64_t bits_hi = (uint64_t)len >> 61;
  for (int i = 0; i < 8; i++) {
    tail[total_blocks - 16 + i] = (uint8_t)(bits_hi >> (56 - i * 8));
    tail[total_blocks - 8 + i] = (uint8_t)(bits_lo >> (56 - i * 8));
  }
  verin_sha512_block(H, tail);
  if (total_blocks == 256) verin_sha512_block(H, tail + 128);
  for (int i = 0; i < 8; i++) {
    for (int j = 0; j < 8; j++) out[i * 8 + j] = (uint8_t)(H[i] >> (56 - j * 8));
  }
}

static void verin_sha256_finish_with_prefix(uint32_t H[8], const uint8_t* data, size_t len, uint64_t prefix_bytes, uint8_t out[32]) {
  size_t off = 0;
  for (; off + 64u <= len; off += 64u) verin_sha256_block(H, data + off);
  uint8_t tail[128];
  size_t rem = len - off;
  size_t pad_total = (rem + 9u <= 64u) ? 64u : 128u;
  if (rem > 0) memcpy(tail, data + off, rem);
  tail[rem] = 0x80;
  memset(tail + rem + 1u, 0, pad_total - rem - 9u);
  uint64_t bit_len = (prefix_bytes + (uint64_t)len) * 8ULL;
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

static void verin_sha512_finish_with_prefix(uint64_t H[8], const uint8_t* data, size_t len, uint64_t prefix_bytes, uint8_t out[64]) {
  size_t pos = 0;
  while (pos + 128u <= len) { verin_sha512_block(H, data + pos); pos += 128u; }
  uint8_t tail[256]; memset(tail, 0, sizeof(tail));
  size_t rem = len - pos;
  if (rem > 0) memcpy(tail, data + pos, rem);
  tail[rem] = 0x80;
  size_t total_blocks = (rem + 1u + 16u <= 128u) ? 128u : 256u;
  uint64_t total_bytes = prefix_bytes + (uint64_t)len;
  uint64_t bits_lo = total_bytes * 8ULL;
  uint64_t bits_hi = total_bytes >> 61;
  for (int i = 0; i < 8; i++) {
    tail[total_blocks - 16u + (size_t)i] = (uint8_t)(bits_hi >> (56 - i * 8));
    tail[total_blocks - 8u + (size_t)i] = (uint8_t)(bits_lo >> (56 - i * 8));
  }
  verin_sha512_block(H, tail);
  if (total_blocks == 256u) verin_sha512_block(H, tail + 128);
  for (int i = 0; i < 8; i++) {
    for (int j = 0; j < 8; j++) out[i * 8 + j] = (uint8_t)(H[i] >> (56 - j * 8));
  }
}

static void verin_hmac_sha256_raw(const uint8_t* key, size_t klen, const uint8_t* msg, size_t mlen, uint8_t out[32]) {
  uint8_t kb[64]; memset(kb, 0, 64);
  if (klen > 64) verin_sha256_raw(key, klen, kb); else if (klen > 0) memcpy(kb, key, klen);
  uint8_t pad[64];
  for (int i = 0; i < 64; i++) pad[i] = kb[i] ^ 0x36;
  uint32_t H[8] = {
    0x6a09e667u,0xbb67ae85u,0x3c6ef372u,0xa54ff53au,0x510e527fu,0x9b05688cu,0x1f83d9abu,0x5be0cd19u
  };
  verin_sha256_block(H, pad);
  uint8_t inner[32];
  verin_sha256_finish_with_prefix(H, msg, mlen, 64ULL, inner);
  for (int i = 0; i < 64; i++) pad[i] = kb[i] ^ 0x5c;
  uint32_t Ho[8] = {
    0x6a09e667u,0xbb67ae85u,0x3c6ef372u,0xa54ff53au,0x510e527fu,0x9b05688cu,0x1f83d9abu,0x5be0cd19u
  };
  verin_sha256_block(Ho, pad);
  verin_sha256_finish_with_prefix(Ho, inner, 32u, 64ULL, out);
}

static void verin_hmac_sha512_raw(const uint8_t* key, size_t klen, const uint8_t* msg, size_t mlen, uint8_t out[64]) {
  uint8_t kb[128]; memset(kb, 0, 128);
  if (klen > 128) verin_sha512_raw(key, klen, kb); else if (klen > 0) memcpy(kb, key, klen);
  uint8_t pad[128];
  for (int i = 0; i < 128; i++) pad[i] = kb[i] ^ 0x36;
  uint64_t H[8] = {
    0x6a09e667f3bcc908ULL,0xbb67ae8584caa73bULL,0x3c6ef372fe94f82bULL,0xa54ff53a5f1d36f1ULL,
    0x510e527fade682d1ULL,0x9b05688c2b3e6c1fULL,0x1f83d9abfb41bd6bULL,0x5be0cd19137e2179ULL
  };
  verin_sha512_block(H, pad);
  uint8_t inner[64];
  verin_sha512_finish_with_prefix(H, msg, mlen, 128ULL, inner);
  for (int i = 0; i < 128; i++) pad[i] = kb[i] ^ 0x5c;
  uint64_t Ho[8] = {
    0x6a09e667f3bcc908ULL,0xbb67ae8584caa73bULL,0x3c6ef372fe94f82bULL,0xa54ff53a5f1d36f1ULL,
    0x510e527fade682d1ULL,0x9b05688c2b3e6c1fULL,0x1f83d9abfb41bd6bULL,0x5be0cd19137e2179ULL
  };
  verin_sha512_block(Ho, pad);
  verin_sha512_finish_with_prefix(Ho, inner, 64u, 128ULL, out);
}

/* --- 2c. HKDF-SHA256 (RFC 5869) --- */
static void verin_hkdf_sha256_raw(const uint8_t* ikm, size_t ikm_len, const uint8_t* salt, size_t salt_len,
                               const uint8_t* info, size_t info_len, uint8_t* out, size_t out_len) {
  uint8_t zero_salt[32] = {0};
  uint8_t prk[32];
  if (!salt || salt_len == 0) verin_hmac_sha256_raw(zero_salt, 32, ikm, ikm_len, prk);
  else verin_hmac_sha256_raw(salt, salt_len, ikm, ikm_len, prk);
  uint8_t prev[32]; size_t prev_len = 0;
  uint8_t* tmp = (uint8_t*)malloc(32 + info_len + 1);
  size_t written = 0; uint8_t ctr = 1;
  while (written < out_len) {
    if (prev_len > 0) memcpy(tmp, prev, prev_len);
    if (info_len > 0) memcpy(tmp + prev_len, info, info_len);
    tmp[prev_len + info_len] = ctr++;
    verin_hmac_sha256_raw(prk, 32, tmp, prev_len + info_len + 1, prev);
    prev_len = 32;
    size_t take = (out_len - written) < 32 ? (out_len - written) : 32;
    memcpy(out + written, prev, take);
    written += take;
  }
  free(tmp);
}

/* --- 2d. PBKDF2-HMAC-SHA256 & scrypt (RFC 7914) --- */
static void verin_pbkdf2_sha256(const uint8_t* pw, size_t pw_len, const uint8_t* salt, size_t salt_len,
                             uint32_t iters, uint8_t* out, size_t out_len) {
  uint8_t kb[64]; memset(kb, 0, 64);
  if (pw_len > 64) verin_sha256_raw(pw, pw_len, kb); else if (pw_len > 0) memcpy(kb, pw, pw_len);
  uint8_t ipad[64], opad[64];
  for (int i = 0; i < 64; i++) { ipad[i] = kb[i] ^ 0x36; opad[i] = kb[i] ^ 0x5c; }
  uint32_t H_in[8] = {
    0x6a09e667u,0xbb67ae85u,0x3c6ef372u,0xa54ff53au,0x510e527fu,0x9b05688cu,0x1f83d9abu,0x5be0cd19u
  };
  uint32_t H_out[8] = {
    0x6a09e667u,0xbb67ae85u,0x3c6ef372u,0xa54ff53au,0x510e527fu,0x9b05688cu,0x1f83d9abu,0x5be0cd19u
  };
  verin_sha256_block(H_in, ipad);
  verin_sha256_block(H_out, opad);

  uint8_t* sb = (uint8_t*)malloc(salt_len + 4);
  if (salt_len > 0) memcpy(sb, salt, salt_len);
  /* Pre-padded 64B message block for 32-byte input after 64-byte pad (total 96 bytes = 768 = 0x300 bits) */
  uint8_t blk64[64];
  memset(blk64, 0, 64);
  blk64[32] = 0x80; blk64[62] = 0x03; blk64[63] = 0x00;

  size_t written = 0; uint32_t blk = 1;
  while (written < out_len) {
    sb[salt_len] = (uint8_t)(blk >> 24); sb[salt_len+1] = (uint8_t)(blk >> 16);
    sb[salt_len+2] = (uint8_t)(blk >> 8); sb[salt_len+3] = (uint8_t)blk;
    uint32_t H[8];
    memcpy(H, H_in, sizeof(H));
    verin_sha256_finish_with_prefix(H, sb, salt_len + 4u, 64ULL, blk64);
    memcpy(H, H_out, sizeof(H));
    verin_sha256_block(H, blk64);
    uint8_t u[32], t[32];
    for (int k = 0; k < 8; k++) {
      u[k*4+0] = (uint8_t)(H[k] >> 24); u[k*4+1] = (uint8_t)(H[k] >> 16);
      u[k*4+2] = (uint8_t)(H[k] >> 8);  u[k*4+3] = (uint8_t)(H[k]);
    }
    memcpy(t, u, 32);
    for (uint32_t i = 1; i < iters; i++) {
      memcpy(blk64, u, 32);
      memcpy(H, H_in, sizeof(H));
      verin_sha256_block(H, blk64);
      for (int k = 0; k < 8; k++) {
        blk64[k*4+0] = (uint8_t)(H[k] >> 24); blk64[k*4+1] = (uint8_t)(H[k] >> 16);
        blk64[k*4+2] = (uint8_t)(H[k] >> 8);  blk64[k*4+3] = (uint8_t)(H[k]);
      }
      memcpy(H, H_out, sizeof(H));
      verin_sha256_block(H, blk64);
      for (int k = 0; k < 8; k++) {
        u[k*4+0] = (uint8_t)(H[k] >> 24); u[k*4+1] = (uint8_t)(H[k] >> 16);
        u[k*4+2] = (uint8_t)(H[k] >> 8);  u[k*4+3] = (uint8_t)(H[k]);
      }
#if defined(__AVX2__)
      _mm256_storeu_si256((__m256i*)t, _mm256_xor_si256(_mm256_loadu_si256((const __m256i*)t), _mm256_loadu_si256((const __m256i*)u)));
#else
      for (int j = 0; j < 32; j++) t[j] ^= u[j];
#endif
    }
    size_t take = (out_len - written) < 32 ? (out_len - written) : 32;
    memcpy(out + written, t, take);
    written += take; blk++;
  }
  free(sb);
}

static void verin_salsa20_8(uint32_t B[16]) {
#if defined(__SSE2__)
  __m128i d0 = _mm_setr_epi32((int)B[0],  (int)B[5],  (int)B[10], (int)B[15]);
  __m128i d1 = _mm_setr_epi32((int)B[4],  (int)B[9],  (int)B[14], (int)B[3]);
  __m128i d2 = _mm_setr_epi32((int)B[8],  (int)B[13], (int)B[2],  (int)B[7]);
  __m128i d3 = _mm_setr_epi32((int)B[12], (int)B[1],  (int)B[6],  (int)B[11]);
  __m128i x0 = d0, x1 = d1, x2 = d2, x3 = d3;
  for (int i = 0; i < 4; i++) {
    __m128i t;
    t = _mm_add_epi32(x0, x3); x1 = _mm_xor_si128(x1, _mm_or_si128(_mm_slli_epi32(t, 7),  _mm_srli_epi32(t, 25)));
    t = _mm_add_epi32(x1, x0); x2 = _mm_xor_si128(x2, _mm_or_si128(_mm_slli_epi32(t, 9),  _mm_srli_epi32(t, 23)));
    t = _mm_add_epi32(x2, x1); x3 = _mm_xor_si128(x3, _mm_or_si128(_mm_slli_epi32(t, 13), _mm_srli_epi32(t, 19)));
    t = _mm_add_epi32(x3, x2); x0 = _mm_xor_si128(x0, _mm_or_si128(_mm_slli_epi32(t, 18), _mm_srli_epi32(t, 14)));
    x1 = _mm_shuffle_epi32(x1, _MM_SHUFFLE(2, 1, 0, 3));
    x2 = _mm_shuffle_epi32(x2, _MM_SHUFFLE(1, 0, 3, 2));
    x3 = _mm_shuffle_epi32(x3, _MM_SHUFFLE(0, 3, 2, 1));
    t = _mm_add_epi32(x0, x1); x3 = _mm_xor_si128(x3, _mm_or_si128(_mm_slli_epi32(t, 7),  _mm_srli_epi32(t, 25)));
    t = _mm_add_epi32(x3, x0); x2 = _mm_xor_si128(x2, _mm_or_si128(_mm_slli_epi32(t, 9),  _mm_srli_epi32(t, 23)));
    t = _mm_add_epi32(x2, x3); x1 = _mm_xor_si128(x1, _mm_or_si128(_mm_slli_epi32(t, 13), _mm_srli_epi32(t, 19)));
    t = _mm_add_epi32(x1, x2); x0 = _mm_xor_si128(x0, _mm_or_si128(_mm_slli_epi32(t, 18), _mm_srli_epi32(t, 14)));
    x1 = _mm_shuffle_epi32(x1, _MM_SHUFFLE(0, 3, 2, 1));
    x2 = _mm_shuffle_epi32(x2, _MM_SHUFFLE(1, 0, 3, 2));
    x3 = _mm_shuffle_epi32(x3, _MM_SHUFFLE(2, 1, 0, 3));
  }
  uint32_t o0[4], o1[4], o2[4], o3[4];
  _mm_storeu_si128((__m128i*)o0, _mm_add_epi32(x0, d0));
  _mm_storeu_si128((__m128i*)o1, _mm_add_epi32(x1, d1));
  _mm_storeu_si128((__m128i*)o2, _mm_add_epi32(x2, d2));
  _mm_storeu_si128((__m128i*)o3, _mm_add_epi32(x3, d3));
  B[0]=o0[0]; B[5]=o0[1]; B[10]=o0[2]; B[15]=o0[3];
  B[4]=o1[0]; B[9]=o1[1]; B[14]=o1[2]; B[3]=o1[3];
  B[8]=o2[0]; B[13]=o2[1]; B[2]=o2[2]; B[7]=o2[3];
  B[12]=o3[0]; B[1]=o3[1]; B[6]=o3[2]; B[11]=o3[3];
#elif defined(__wasm_simd128__)
  v128_t d0 = wasm_u32x4_make(B[0],  B[5],  B[10], B[15]);
  v128_t d1 = wasm_u32x4_make(B[4],  B[9],  B[14], B[3]);
  v128_t d2 = wasm_u32x4_make(B[8],  B[13], B[2],  B[7]);
  v128_t d3 = wasm_u32x4_make(B[12], B[1],  B[6],  B[11]);
  v128_t x0 = d0, x1 = d1, x2 = d2, x3 = d3;
  for (int i = 0; i < 4; i++) {
    v128_t t;
    t = wasm_i32x4_add(x0, x3); x1 = wasm_v128_xor(x1, wasm_v128_or(wasm_i32x4_shl(t, 7),  wasm_u32x4_shr(t, 25)));
    t = wasm_i32x4_add(x1, x0); x2 = wasm_v128_xor(x2, wasm_v128_or(wasm_i32x4_shl(t, 9),  wasm_u32x4_shr(t, 23)));
    t = wasm_i32x4_add(x2, x1); x3 = wasm_v128_xor(x3, wasm_v128_or(wasm_i32x4_shl(t, 13), wasm_u32x4_shr(t, 19)));
    t = wasm_i32x4_add(x3, x2); x0 = wasm_v128_xor(x0, wasm_v128_or(wasm_i32x4_shl(t, 18), wasm_u32x4_shr(t, 14)));
    x1 = wasm_i32x4_shuffle(x1, x1, 3, 0, 1, 2);
    x2 = wasm_i32x4_shuffle(x2, x2, 2, 3, 0, 1);
    x3 = wasm_i32x4_shuffle(x3, x3, 1, 2, 3, 0);
    t = wasm_i32x4_add(x0, x1); x3 = wasm_v128_xor(x3, wasm_v128_or(wasm_i32x4_shl(t, 7),  wasm_u32x4_shr(t, 25)));
    t = wasm_i32x4_add(x3, x0); x2 = wasm_v128_xor(x2, wasm_v128_or(wasm_i32x4_shl(t, 9),  wasm_u32x4_shr(t, 23)));
    t = wasm_i32x4_add(x2, x3); x1 = wasm_v128_xor(x1, wasm_v128_or(wasm_i32x4_shl(t, 13), wasm_u32x4_shr(t, 19)));
    t = wasm_i32x4_add(x1, x2); x0 = wasm_v128_xor(x0, wasm_v128_or(wasm_i32x4_shl(t, 18), wasm_u32x4_shr(t, 14)));
    x1 = wasm_i32x4_shuffle(x1, x1, 1, 2, 3, 0);
    x2 = wasm_i32x4_shuffle(x2, x2, 2, 3, 0, 1);
    x3 = wasm_i32x4_shuffle(x3, x3, 3, 0, 1, 2);
  }
  uint32_t o0[4], o1[4], o2[4], o3[4];
  wasm_v128_store(o0, wasm_i32x4_add(x0, d0));
  wasm_v128_store(o1, wasm_i32x4_add(x1, d1));
  wasm_v128_store(o2, wasm_i32x4_add(x2, d2));
  wasm_v128_store(o3, wasm_i32x4_add(x3, d3));
  B[0]=o0[0]; B[5]=o0[1]; B[10]=o0[2]; B[15]=o0[3];
  B[4]=o1[0]; B[9]=o1[1]; B[14]=o1[2]; B[3]=o1[3];
  B[8]=o2[0]; B[13]=o2[1]; B[2]=o2[2]; B[7]=o2[3];
  B[12]=o3[0]; B[1]=o3[1]; B[6]=o3[2]; B[11]=o3[3];
#else
  uint32_t x[16]; memcpy(x, B, 64);
  for (int i = 0; i < 8; i += 2) {
    x[ 4] ^= verin_rotl32(x[ 0]+x[12], 7); x[ 8] ^= verin_rotl32(x[ 4]+x[ 0], 9);
    x[12] ^= verin_rotl32(x[ 8]+x[ 4],13); x[ 0] ^= verin_rotl32(x[12]+x[ 8],18);
    x[ 9] ^= verin_rotl32(x[ 5]+x[ 1], 7); x[13] ^= verin_rotl32(x[ 9]+x[ 5], 9);
    x[ 1] ^= verin_rotl32(x[13]+x[ 9],13); x[ 5] ^= verin_rotl32(x[ 1]+x[13],18);
    x[14] ^= verin_rotl32(x[10]+x[ 6], 7); x[ 2] ^= verin_rotl32(x[14]+x[10], 9);
    x[ 6] ^= verin_rotl32(x[ 2]+x[14],13); x[10] ^= verin_rotl32(x[ 6]+x[ 2],18);
    x[ 3] ^= verin_rotl32(x[15]+x[11], 7); x[ 7] ^= verin_rotl32(x[ 3]+x[15], 9);
    x[11] ^= verin_rotl32(x[ 7]+x[ 3],13); x[15] ^= verin_rotl32(x[11]+x[ 7],18);
    x[ 1] ^= verin_rotl32(x[ 0]+x[ 3], 7); x[ 2] ^= verin_rotl32(x[ 1]+x[ 0], 9);
    x[ 3] ^= verin_rotl32(x[ 2]+x[ 1],13); x[ 0] ^= verin_rotl32(x[ 3]+x[ 2],18);
    x[ 6] ^= verin_rotl32(x[ 5]+x[ 4], 7); x[ 7] ^= verin_rotl32(x[ 6]+x[ 5], 9);
    x[ 4] ^= verin_rotl32(x[ 7]+x[ 6],13); x[ 5] ^= verin_rotl32(x[ 4]+x[ 7],18);
    x[11] ^= verin_rotl32(x[10]+x[ 9], 7); x[ 8] ^= verin_rotl32(x[11]+x[10], 9);
    x[ 9] ^= verin_rotl32(x[ 8]+x[11],13); x[10] ^= verin_rotl32(x[ 9]+x[ 8],18);
    x[12] ^= verin_rotl32(x[15]+x[14], 7); x[13] ^= verin_rotl32(x[12]+x[15], 9);
    x[14] ^= verin_rotl32(x[13]+x[12],13); x[15] ^= verin_rotl32(x[14]+x[13],18);
  }
  for (int i = 0; i < 16; i++) B[i] += x[i];
#endif
}

static void verin_scrypt_blockmix(uint32_t* B, uint32_t* Y, uint32_t r) {
  uint32_t X[16];
  memcpy(X, B + (2 * r - 1) * 16, 64);
  for (uint32_t i = 0; i < 2 * r; i++) {
    for (int k = 0; k < 16; k++) X[k] ^= B[i * 16 + k];
    verin_salsa20_8(X);
    uint32_t dst = (i & 1u) ? (r + (i >> 1)) : (i >> 1);
    memcpy(Y + dst * 16, X, 64);
  }
  memcpy(B, Y, (size_t)r * 128);
}

static void verin_scrypt_raw(const uint8_t* pw, size_t pw_len, const uint8_t* salt, size_t salt_len,
                          uint32_t N, uint32_t r, uint32_t p, uint8_t* out, size_t out_len) {
  size_t bsize = (size_t)128 * r;
  uint8_t* B = (uint8_t*)malloc(bsize * p);
  uint32_t* V = (uint32_t*)malloc(bsize * N);
  uint32_t* Y = (uint32_t*)malloc(bsize);
  verin_pbkdf2_sha256(pw, pw_len, salt, salt_len, 1, B, bsize * p);
  for (uint32_t i = 0; i < p; i++) {
    uint32_t* Xi = (uint32_t*)(B + i * bsize);
    for (uint32_t k = 0; k < N; k++) {
      memcpy(V + (size_t)k * 32 * r, Xi, bsize);
      verin_scrypt_blockmix(Xi, Y, r);
    }
    for (uint32_t k = 0; k < N; k++) {
      uint32_t j = Xi[(2 * r - 1) * 16] & (N - 1);
      uint32_t* Vj = V + (size_t)j * 32 * r;
      for (uint32_t m = 0; m < 32 * r; m++) Xi[m] ^= Vj[m];
      verin_scrypt_blockmix(Xi, Y, r);
    }
  }
  verin_pbkdf2_sha256(pw, pw_len, B, bsize * p, 1, out, out_len);
  free(Y); free(V); free(B);
}

/* --- 2e. ChaCha20-Poly1305 AEAD (RFC 8439) --- */
#if !defined(__SSE2__) && !defined(__wasm_simd128__)
static inline void verin_chacha_qr(uint32_t s[16], int a, int b, int c, int d) {
  s[a] += s[b]; s[d] = verin_rotl32(s[d] ^ s[a], 16);
  s[c] += s[d]; s[b] = verin_rotl32(s[b] ^ s[c], 12);
  s[a] += s[b]; s[d] = verin_rotl32(s[d] ^ s[a], 8);
  s[c] += s[d]; s[b] = verin_rotl32(s[b] ^ s[c], 7);
}
#endif

static void verin_chacha20_block(const uint8_t key[32], uint32_t ctr, const uint8_t nonce[12], uint8_t out[64]) {
  uint32_t st[16];
  st[0] = 0x61707865u; st[1] = 0x3320646eu; st[2] = 0x79622d32u; st[3] = 0x6b206574u;
  memcpy(st + 4, key, 32);
  st[12] = ctr;
  memcpy(st + 13, nonce, 12);
#if defined(__SSE2__)
  __m128i s0 = _mm_loadu_si128((const __m128i*)(st + 0));
  __m128i s1 = _mm_loadu_si128((const __m128i*)(st + 4));
  __m128i s2 = _mm_loadu_si128((const __m128i*)(st + 8));
  __m128i s3 = _mm_loadu_si128((const __m128i*)(st + 12));
  __m128i r0 = s0, r1 = s1, r2 = s2, r3 = s3;
#if defined(__SSSE3__)
  const __m128i rot16 = _mm_setr_epi8(2,3,0,1, 6,7,4,5, 10,11,8,9, 14,15,12,13);
  const __m128i rot8  = _mm_setr_epi8(3,0,1,2, 7,4,5,6, 11,8,9,10, 15,12,13,14);
#endif
  for (int i = 0; i < 10; i++) {
    /* Column round */
    r0 = _mm_add_epi32(r0, r1); r3 = _mm_xor_si128(r3, r0);
#if defined(__SSSE3__)
    r3 = _mm_shuffle_epi8(r3, rot16);
#else
    r3 = _mm_or_si128(_mm_slli_epi32(r3, 16), _mm_srli_epi32(r3, 16));
#endif
    r2 = _mm_add_epi32(r2, r3); r1 = _mm_xor_si128(r1, r2);
    r1 = _mm_or_si128(_mm_slli_epi32(r1, 12), _mm_srli_epi32(r1, 20));
    r0 = _mm_add_epi32(r0, r1); r3 = _mm_xor_si128(r3, r0);
#if defined(__SSSE3__)
    r3 = _mm_shuffle_epi8(r3, rot8);
#else
    r3 = _mm_or_si128(_mm_slli_epi32(r3, 8), _mm_srli_epi32(r3, 24));
#endif
    r2 = _mm_add_epi32(r2, r3); r1 = _mm_xor_si128(r1, r2);
    r1 = _mm_or_si128(_mm_slli_epi32(r1, 7), _mm_srli_epi32(r1, 25));
    /* Diagonal alignment */
    r1 = _mm_shuffle_epi32(r1, _MM_SHUFFLE(0, 3, 2, 1));
    r2 = _mm_shuffle_epi32(r2, _MM_SHUFFLE(1, 0, 3, 2));
    r3 = _mm_shuffle_epi32(r3, _MM_SHUFFLE(2, 1, 0, 3));
    /* Diagonal round */
    r0 = _mm_add_epi32(r0, r1); r3 = _mm_xor_si128(r3, r0);
#if defined(__SSSE3__)
    r3 = _mm_shuffle_epi8(r3, rot16);
#else
    r3 = _mm_or_si128(_mm_slli_epi32(r3, 16), _mm_srli_epi32(r3, 16));
#endif
    r2 = _mm_add_epi32(r2, r3); r1 = _mm_xor_si128(r1, r2);
    r1 = _mm_or_si128(_mm_slli_epi32(r1, 12), _mm_srli_epi32(r1, 20));
    r0 = _mm_add_epi32(r0, r1); r3 = _mm_xor_si128(r3, r0);
#if defined(__SSSE3__)
    r3 = _mm_shuffle_epi8(r3, rot8);
#else
    r3 = _mm_or_si128(_mm_slli_epi32(r3, 8), _mm_srli_epi32(r3, 24));
#endif
    r2 = _mm_add_epi32(r2, r3); r1 = _mm_xor_si128(r1, r2);
    r1 = _mm_or_si128(_mm_slli_epi32(r1, 7), _mm_srli_epi32(r1, 25));
    /* Undo diagonal alignment */
    r1 = _mm_shuffle_epi32(r1, _MM_SHUFFLE(2, 1, 0, 3));
    r2 = _mm_shuffle_epi32(r2, _MM_SHUFFLE(1, 0, 3, 2));
    r3 = _mm_shuffle_epi32(r3, _MM_SHUFFLE(0, 3, 2, 1));
  }
  _mm_storeu_si128((__m128i*)(out + 0),  _mm_add_epi32(r0, s0));
  _mm_storeu_si128((__m128i*)(out + 16), _mm_add_epi32(r1, s1));
  _mm_storeu_si128((__m128i*)(out + 32), _mm_add_epi32(r2, s2));
  _mm_storeu_si128((__m128i*)(out + 48), _mm_add_epi32(r3, s3));
#elif defined(__wasm_simd128__)
  v128_t s0 = wasm_v128_load(st + 0), s1 = wasm_v128_load(st + 4);
  v128_t s2 = wasm_v128_load(st + 8), s3 = wasm_v128_load(st + 12);
  v128_t r0 = s0, r1 = s1, r2 = s2, r3 = s3;
  for (int i = 0; i < 10; i++) {
    r0 = wasm_i32x4_add(r0, r1); r3 = wasm_v128_xor(r3, r0);
    r3 = wasm_v128_or(wasm_i32x4_shl(r3, 16), wasm_u32x4_shr(r3, 16));
    r2 = wasm_i32x4_add(r2, r3); r1 = wasm_v128_xor(r1, r2);
    r1 = wasm_v128_or(wasm_i32x4_shl(r1, 12), wasm_u32x4_shr(r1, 20));
    r0 = wasm_i32x4_add(r0, r1); r3 = wasm_v128_xor(r3, r0);
    r3 = wasm_v128_or(wasm_i32x4_shl(r3, 8), wasm_u32x4_shr(r3, 24));
    r2 = wasm_i32x4_add(r2, r3); r1 = wasm_v128_xor(r1, r2);
    r1 = wasm_v128_or(wasm_i32x4_shl(r1, 7), wasm_u32x4_shr(r1, 25));
    r1 = wasm_i32x4_shuffle(r1, r1, 1, 2, 3, 0);
    r2 = wasm_i32x4_shuffle(r2, r2, 2, 3, 0, 1);
    r3 = wasm_i32x4_shuffle(r3, r3, 3, 0, 1, 2);
    r0 = wasm_i32x4_add(r0, r1); r3 = wasm_v128_xor(r3, r0);
    r3 = wasm_v128_or(wasm_i32x4_shl(r3, 16), wasm_u32x4_shr(r3, 16));
    r2 = wasm_i32x4_add(r2, r3); r1 = wasm_v128_xor(r1, r2);
    r1 = wasm_v128_or(wasm_i32x4_shl(r1, 12), wasm_u32x4_shr(r1, 20));
    r0 = wasm_i32x4_add(r0, r1); r3 = wasm_v128_xor(r3, r0);
    r3 = wasm_v128_or(wasm_i32x4_shl(r3, 8), wasm_u32x4_shr(r3, 24));
    r2 = wasm_i32x4_add(r2, r3); r1 = wasm_v128_xor(r1, r2);
    r1 = wasm_v128_or(wasm_i32x4_shl(r1, 7), wasm_u32x4_shr(r1, 25));
    r1 = wasm_i32x4_shuffle(r1, r1, 3, 0, 1, 2);
    r2 = wasm_i32x4_shuffle(r2, r2, 2, 3, 0, 1);
    r3 = wasm_i32x4_shuffle(r3, r3, 1, 2, 3, 0);
  }
  wasm_v128_store(out + 0,  wasm_i32x4_add(r0, s0));
  wasm_v128_store(out + 16, wasm_i32x4_add(r1, s1));
  wasm_v128_store(out + 32, wasm_i32x4_add(r2, s2));
  wasm_v128_store(out + 48, wasm_i32x4_add(r3, s3));
#else
  uint32_t x[16];
  memcpy(x, st, 64);
  for (int i = 0; i < 10; i++) {
    verin_chacha_qr(x, 0, 4, 8, 12); verin_chacha_qr(x, 1, 5, 9, 13);
    verin_chacha_qr(x, 2, 6, 10, 14); verin_chacha_qr(x, 3, 7, 11, 15);
    verin_chacha_qr(x, 0, 5, 10, 15); verin_chacha_qr(x, 1, 6, 11, 12);
    verin_chacha_qr(x, 2, 7, 8, 13); verin_chacha_qr(x, 3, 4, 9, 14);
  }
  for (int i = 0; i < 16; i++) x[i] += st[i];
  memcpy(out, x, 64);
#endif
}

static void verin_chacha20_xor(const uint8_t key[32], uint32_t ctr, const uint8_t nonce[12], const uint8_t* in, uint8_t* out, size_t len) {
  size_t pos = 0;
#if defined(__AVX2__)
  if (len >= 128) {
    uint32_t st[16];
    st[0] = 0x61707865u; st[1] = 0x3320646eu; st[2] = 0x79622d32u; st[3] = 0x6b206574u;
    memcpy(st + 4, key, 32);
    st[12] = 0;
    memcpy(st + 13, nonce, 12);
    __m128i k0 = _mm_loadu_si128((const __m128i*)(st + 0));
    __m128i k1 = _mm_loadu_si128((const __m128i*)(st + 4));
    __m128i k2 = _mm_loadu_si128((const __m128i*)(st + 8));
    __m128i k3_base = _mm_loadu_si128((const __m128i*)(st + 12));
    __m256i s0 = _mm256_broadcastsi128_si256(k0);
    __m256i s1 = _mm256_broadcastsi128_si256(k1);
    __m256i s2 = _mm256_broadcastsi128_si256(k2);
    __m256i s3_base = _mm256_broadcastsi128_si256(k3_base);
    const __m256i rot16 = _mm256_setr_epi8(
      2,3,0,1, 6,7,4,5, 10,11,8,9, 14,15,12,13,
      2,3,0,1, 6,7,4,5, 10,11,8,9, 14,15,12,13);
    const __m256i rot8 = _mm256_setr_epi8(
      3,0,1,2, 7,4,5,6, 11,8,9,10, 15,12,13,14,
      3,0,1,2, 7,4,5,6, 11,8,9,10, 15,12,13,14);
    #define VERIN_CHACHA_AVX2_ROUND(a0, a1, a2, a3) do { \
      a0 = _mm256_add_epi32(a0, a1); a3 = _mm256_shuffle_epi8(_mm256_xor_si256(a3, a0), rot16); \
      a2 = _mm256_add_epi32(a2, a3); a1 = _mm256_xor_si256(a1, a2); \
      a1 = _mm256_or_si256(_mm256_slli_epi32(a1, 12), _mm256_srli_epi32(a1, 20)); \
      a0 = _mm256_add_epi32(a0, a1); a3 = _mm256_shuffle_epi8(_mm256_xor_si256(a3, a0), rot8); \
      a2 = _mm256_add_epi32(a2, a3); a1 = _mm256_xor_si256(a1, a2); \
      a1 = _mm256_or_si256(_mm256_slli_epi32(a1, 7), _mm256_srli_epi32(a1, 25)); \
    } while (0)
    #define VERIN_CHACHA_AVX2_XOR2(dst_p, src_p, x0, x1, x2, x3) do { \
      __m128i lo0 = _mm256_castsi256_si128(x0), hi0 = _mm256_extracti128_si256(x0, 1); \
      __m128i lo1 = _mm256_castsi256_si128(x1), hi1 = _mm256_extracti128_si256(x1, 1); \
      __m128i lo2 = _mm256_castsi256_si128(x2), hi2 = _mm256_extracti128_si256(x2, 1); \
      __m128i lo3 = _mm256_castsi256_si128(x3), hi3 = _mm256_extracti128_si256(x3, 1); \
      _mm_storeu_si128((__m128i*)((dst_p) + 0),   _mm_xor_si128(lo0, _mm_loadu_si128((const __m128i*)((src_p) + 0)))); \
      _mm_storeu_si128((__m128i*)((dst_p) + 16),  _mm_xor_si128(lo1, _mm_loadu_si128((const __m128i*)((src_p) + 16)))); \
      _mm_storeu_si128((__m128i*)((dst_p) + 32),  _mm_xor_si128(lo2, _mm_loadu_si128((const __m128i*)((src_p) + 32)))); \
      _mm_storeu_si128((__m128i*)((dst_p) + 48),  _mm_xor_si128(lo3, _mm_loadu_si128((const __m128i*)((src_p) + 48)))); \
      _mm_storeu_si128((__m128i*)((dst_p) + 64),  _mm_xor_si128(hi0, _mm_loadu_si128((const __m128i*)((src_p) + 64)))); \
      _mm_storeu_si128((__m128i*)((dst_p) + 80),  _mm_xor_si128(hi1, _mm_loadu_si128((const __m128i*)((src_p) + 80)))); \
      _mm_storeu_si128((__m128i*)((dst_p) + 96),  _mm_xor_si128(hi2, _mm_loadu_si128((const __m128i*)((src_p) + 96)))); \
      _mm_storeu_si128((__m128i*)((dst_p) + 112), _mm_xor_si128(hi3, _mm_loadu_si128((const __m128i*)((src_p) + 112)))); \
    } while (0)
    /* 4-block (256-byte) interleaved AVX2 loop */
    for (; pos + 256 <= len; pos += 256, ctr += 4) {
      __m256i s3a = _mm256_add_epi32(s3_base, _mm256_setr_epi32((int)ctr, 0, 0, 0, (int)(ctr + 1u), 0, 0, 0));
      __m256i s3b = _mm256_add_epi32(s3_base, _mm256_setr_epi32((int)(ctr + 2u), 0, 0, 0, (int)(ctr + 3u), 0, 0, 0));
      __m256i a0 = s0, a1 = s1, a2 = s2, a3 = s3a;
      __m256i b0 = s0, b1 = s1, b2 = s2, b3 = s3b;
      for (int i = 0; i < 10; i++) {
        VERIN_CHACHA_AVX2_ROUND(a0, a1, a2, a3);
        VERIN_CHACHA_AVX2_ROUND(b0, b1, b2, b3);
        a1 = _mm256_shuffle_epi32(a1, _MM_SHUFFLE(0, 3, 2, 1));
        a2 = _mm256_shuffle_epi32(a2, _MM_SHUFFLE(1, 0, 3, 2));
        a3 = _mm256_shuffle_epi32(a3, _MM_SHUFFLE(2, 1, 0, 3));
        b1 = _mm256_shuffle_epi32(b1, _MM_SHUFFLE(0, 3, 2, 1));
        b2 = _mm256_shuffle_epi32(b2, _MM_SHUFFLE(1, 0, 3, 2));
        b3 = _mm256_shuffle_epi32(b3, _MM_SHUFFLE(2, 1, 0, 3));
        VERIN_CHACHA_AVX2_ROUND(a0, a1, a2, a3);
        VERIN_CHACHA_AVX2_ROUND(b0, b1, b2, b3);
        a1 = _mm256_shuffle_epi32(a1, _MM_SHUFFLE(2, 1, 0, 3));
        a2 = _mm256_shuffle_epi32(a2, _MM_SHUFFLE(1, 0, 3, 2));
        a3 = _mm256_shuffle_epi32(a3, _MM_SHUFFLE(0, 3, 2, 1));
        b1 = _mm256_shuffle_epi32(b1, _MM_SHUFFLE(2, 1, 0, 3));
        b2 = _mm256_shuffle_epi32(b2, _MM_SHUFFLE(1, 0, 3, 2));
        b3 = _mm256_shuffle_epi32(b3, _MM_SHUFFLE(0, 3, 2, 1));
      }
      a0 = _mm256_add_epi32(a0, s0); a1 = _mm256_add_epi32(a1, s1);
      a2 = _mm256_add_epi32(a2, s2); a3 = _mm256_add_epi32(a3, s3a);
      b0 = _mm256_add_epi32(b0, s0); b1 = _mm256_add_epi32(b1, s1);
      b2 = _mm256_add_epi32(b2, s2); b3 = _mm256_add_epi32(b3, s3b);
      VERIN_CHACHA_AVX2_XOR2(out + pos, in + pos, a0, a1, a2, a3);
      VERIN_CHACHA_AVX2_XOR2(out + pos + 128, in + pos + 128, b0, b1, b2, b3);
    }
    /* 2-block (128-byte) AVX2 tail */
    for (; pos + 128 <= len; pos += 128, ctr += 2) {
      __m256i s3a = _mm256_add_epi32(s3_base, _mm256_setr_epi32((int)ctr, 0, 0, 0, (int)(ctr + 1u), 0, 0, 0));
      __m256i a0 = s0, a1 = s1, a2 = s2, a3 = s3a;
      for (int i = 0; i < 10; i++) {
        VERIN_CHACHA_AVX2_ROUND(a0, a1, a2, a3);
        a1 = _mm256_shuffle_epi32(a1, _MM_SHUFFLE(0, 3, 2, 1));
        a2 = _mm256_shuffle_epi32(a2, _MM_SHUFFLE(1, 0, 3, 2));
        a3 = _mm256_shuffle_epi32(a3, _MM_SHUFFLE(2, 1, 0, 3));
        VERIN_CHACHA_AVX2_ROUND(a0, a1, a2, a3);
        a1 = _mm256_shuffle_epi32(a1, _MM_SHUFFLE(2, 1, 0, 3));
        a2 = _mm256_shuffle_epi32(a2, _MM_SHUFFLE(1, 0, 3, 2));
        a3 = _mm256_shuffle_epi32(a3, _MM_SHUFFLE(0, 3, 2, 1));
      }
      a0 = _mm256_add_epi32(a0, s0); a1 = _mm256_add_epi32(a1, s1);
      a2 = _mm256_add_epi32(a2, s2); a3 = _mm256_add_epi32(a3, s3a);
      VERIN_CHACHA_AVX2_XOR2(out + pos, in + pos, a0, a1, a2, a3);
    }
    #undef VERIN_CHACHA_AVX2_ROUND
    #undef VERIN_CHACHA_AVX2_XOR2
  }
#endif
  uint8_t blk[64];
  for (; pos < len; pos += 64, ctr++) {
    verin_chacha20_block(key, ctr, nonce, blk);
    size_t n = (len - pos) < 64 ? (len - pos) : 64;
    for (size_t i = 0; i < n; i++) out[pos + i] = in[pos + i] ^ blk[i];
  }
}

/* Poly1305 (radix 2^26, constant-time) */
typedef struct { uint32_t r[5], h[5], pad[4]; uint8_t buf[16]; size_t leftover; } VerinPoly1305;

static void verin_poly1305_init(VerinPoly1305* st, const uint8_t key[32]) {
  uint32_t t0, t1, t2, t3;
  memcpy(&t0, key, 4); memcpy(&t1, key+4, 4); memcpy(&t2, key+8, 4); memcpy(&t3, key+12, 4);
  st->r[0] = t0 & 0x3ffffffu;
  st->r[1] = ((t0 >> 26) | (t1 << 6)) & 0x3ffff03u;
  st->r[2] = ((t1 >> 20) | (t2 << 12)) & 0x3ffc0ffu;
  st->r[3] = ((t2 >> 14) | (t3 << 18)) & 0x3f03fffu;
  st->r[4] = (t3 >> 8) & 0x00fffffu;
  memset(st->h, 0, sizeof(st->h));
  memcpy(st->pad, key + 16, 16);
  st->leftover = 0;
}

#if defined(__AVX2__)
static inline void verin_poly1305_mul26(uint32_t out[5], const uint32_t a[5], const uint32_t b[5]) {
  uint32_t s1 = b[1] * 5u, s2 = b[2] * 5u, s3 = b[3] * 5u, s4 = b[4] * 5u;
  uint64_t d0 = (uint64_t)a[0]*b[0] + (uint64_t)a[1]*s4 + (uint64_t)a[2]*s3 + (uint64_t)a[3]*s2 + (uint64_t)a[4]*s1;
  uint64_t d1 = (uint64_t)a[0]*b[1] + (uint64_t)a[1]*b[0] + (uint64_t)a[2]*s4 + (uint64_t)a[3]*s3 + (uint64_t)a[4]*s2;
  uint64_t d2 = (uint64_t)a[0]*b[2] + (uint64_t)a[1]*b[1] + (uint64_t)a[2]*b[0] + (uint64_t)a[3]*s4 + (uint64_t)a[4]*s3;
  uint64_t d3 = (uint64_t)a[0]*b[3] + (uint64_t)a[1]*b[2] + (uint64_t)a[2]*b[1] + (uint64_t)a[3]*b[0] + (uint64_t)a[4]*s4;
  uint64_t d4 = (uint64_t)a[0]*b[4] + (uint64_t)a[1]*b[3] + (uint64_t)a[2]*b[2] + (uint64_t)a[3]*b[1] + (uint64_t)a[4]*b[0];
  uint64_t c;
  c = d0 >> 26; out[0] = (uint32_t)d0 & 0x3ffffffu; d1 += c;
  c = d1 >> 26; out[1] = (uint32_t)d1 & 0x3ffffffu; d2 += c;
  c = d2 >> 26; out[2] = (uint32_t)d2 & 0x3ffffffu; d3 += c;
  c = d3 >> 26; out[3] = (uint32_t)d3 & 0x3ffffffu; d4 += c;
  c = d4 >> 26; out[4] = (uint32_t)d4 & 0x3ffffffu;
  uint64_t t0 = (uint64_t)out[0] + c * 5ULL;
  c = t0 >> 26; out[0] = (uint32_t)t0 & 0x3ffffffu;
  uint64_t t1 = (uint64_t)out[1] + c;
  c = t1 >> 26; out[1] = (uint32_t)t1 & 0x3ffffffu;
  out[2] += (uint32_t)c;
}

static inline void verin_poly1305_load4_avx2(const uint8_t* m, uint32_t hibit,
  __m256i* m0, __m256i* m1, __m256i* m2, __m256i* m3, __m256i* m4) {
  const __m256i mask26 = _mm256_set1_epi64x(0x3ffffffULL);
  const __m256i v01 = _mm256_loadu_si256((const __m256i*)(m + 0));
  const __m256i v23 = _mm256_loadu_si256((const __m256i*)(m + 32));
  const __m256i lo = _mm256_permute4x64_epi64(_mm256_unpacklo_epi64(v01, v23), 0xD8);
  const __m256i hi = _mm256_permute4x64_epi64(_mm256_unpackhi_epi64(v01, v23), 0xD8);
  *m0 = _mm256_and_si256(lo, mask26);
  *m1 = _mm256_and_si256(_mm256_srli_epi64(lo, 26), mask26);
  *m2 = _mm256_and_si256(_mm256_or_si256(_mm256_srli_epi64(lo, 52), _mm256_slli_epi64(hi, 12)), mask26);
  *m3 = _mm256_and_si256(_mm256_srli_epi64(hi, 14), mask26);
  *m4 = _mm256_or_si256(_mm256_srli_epi64(hi, 40), _mm256_set1_epi64x((uint64_t)hibit));
}
#endif

static void verin_poly1305_blocks(VerinPoly1305* st, const uint8_t* m, size_t bytes, uint32_t hibit) {
  uint32_t r0=st->r[0], r1=st->r[1], r2=st->r[2], r3=st->r[3], r4=st->r[4];
  uint32_t s1=r1*5, s2=r2*5, s3=r3*5, s4=r4*5;
  uint32_t h0=st->h[0], h1=st->h[1], h2=st->h[2], h3=st->h[3], h4=st->h[4];
#if defined(__AVX2__)
  if (bytes >= 64) {
    uint32_t p2[5], p3[5], p4[5];
    verin_poly1305_mul26(p2, st->r, st->r);
    verin_poly1305_mul26(p3, p2, st->r);
    verin_poly1305_mul26(p4, p2, p2);
    const __m256i mask26 = _mm256_set1_epi64x(0x3ffffffULL);
    __m256i H0, H1, H2, H3, H4;
    verin_poly1305_load4_avx2(m, hibit, &H0, &H1, &H2, &H3, &H4);
    H0 = _mm256_add_epi64(H0, _mm256_setr_epi64x(h0, 0, 0, 0));
    H1 = _mm256_add_epi64(H1, _mm256_setr_epi64x(h1, 0, 0, 0));
    H2 = _mm256_add_epi64(H2, _mm256_setr_epi64x(h2, 0, 0, 0));
    H3 = _mm256_add_epi64(H3, _mm256_setr_epi64x(h3, 0, 0, 0));
    H4 = _mm256_add_epi64(H4, _mm256_setr_epi64x(h4, 0, 0, 0));
    m += 64; bytes -= 64;
    const __m256i R0 = _mm256_set1_epi64x(p4[0]), R1 = _mm256_set1_epi64x(p4[1]),
                  R2 = _mm256_set1_epi64x(p4[2]), R3 = _mm256_set1_epi64x(p4[3]), R4 = _mm256_set1_epi64x(p4[4]);
    const __m256i S1 = _mm256_set1_epi64x((uint64_t)p4[1]*5ULL), S2 = _mm256_set1_epi64x((uint64_t)p4[2]*5ULL),
                  S3 = _mm256_set1_epi64x((uint64_t)p4[3]*5ULL), S4 = _mm256_set1_epi64x((uint64_t)p4[4]*5ULL);
    while (bytes >= 64) {
      __m256i D0 = _mm256_add_epi64(_mm256_add_epi64(_mm256_mul_epu32(H0, R0), _mm256_mul_epu32(H1, S4)),
                   _mm256_add_epi64(_mm256_add_epi64(_mm256_mul_epu32(H2, S3), _mm256_mul_epu32(H3, S2)), _mm256_mul_epu32(H4, S1)));
      __m256i D1 = _mm256_add_epi64(_mm256_add_epi64(_mm256_mul_epu32(H0, R1), _mm256_mul_epu32(H1, R0)),
                   _mm256_add_epi64(_mm256_add_epi64(_mm256_mul_epu32(H2, S4), _mm256_mul_epu32(H3, S3)), _mm256_mul_epu32(H4, S2)));
      __m256i D2 = _mm256_add_epi64(_mm256_add_epi64(_mm256_mul_epu32(H0, R2), _mm256_mul_epu32(H1, R1)),
                   _mm256_add_epi64(_mm256_add_epi64(_mm256_mul_epu32(H2, R0), _mm256_mul_epu32(H3, S4)), _mm256_mul_epu32(H4, S3)));
      __m256i D3 = _mm256_add_epi64(_mm256_add_epi64(_mm256_mul_epu32(H0, R3), _mm256_mul_epu32(H1, R2)),
                   _mm256_add_epi64(_mm256_add_epi64(_mm256_mul_epu32(H2, R1), _mm256_mul_epu32(H3, R0)), _mm256_mul_epu32(H4, S4)));
      __m256i D4 = _mm256_add_epi64(_mm256_add_epi64(_mm256_mul_epu32(H0, R4), _mm256_mul_epu32(H1, R3)),
                   _mm256_add_epi64(_mm256_add_epi64(_mm256_mul_epu32(H2, R2), _mm256_mul_epu32(H3, R1)), _mm256_mul_epu32(H4, R0)));
      __m256i M0, M1, M2, M3, M4;
      verin_poly1305_load4_avx2(m, hibit, &M0, &M1, &M2, &M3, &M4);
      __m256i c;
      c = _mm256_srli_epi64(D0, 26); H0 = _mm256_and_si256(D0, mask26); D1 = _mm256_add_epi64(D1, c);
      c = _mm256_srli_epi64(D1, 26); H1 = _mm256_and_si256(D1, mask26); D2 = _mm256_add_epi64(D2, c);
      c = _mm256_srli_epi64(D2, 26); H2 = _mm256_and_si256(D2, mask26); D3 = _mm256_add_epi64(D3, c);
      c = _mm256_srli_epi64(D3, 26); H3 = _mm256_and_si256(D3, mask26); D4 = _mm256_add_epi64(D4, c);
      c = _mm256_srli_epi64(D4, 26); H4 = _mm256_and_si256(D4, mask26);
      H0 = _mm256_add_epi64(H0, _mm256_add_epi64(c, _mm256_slli_epi64(c, 2)));
      c = _mm256_srli_epi64(H0, 26); H0 = _mm256_and_si256(H0, mask26);
      H1 = _mm256_add_epi64(H1, c);
      H0 = _mm256_add_epi64(H0, M0); H1 = _mm256_add_epi64(H1, M1);
      H2 = _mm256_add_epi64(H2, M2); H3 = _mm256_add_epi64(H3, M3); H4 = _mm256_add_epi64(H4, M4);
      m += 64; bytes -= 64;
    }
    /* Final 4-lane combine: L[0]*r^4 + L[1]*r^3 + L[2]*r^2 + L[3]*r^1 */
    const __m256i F0 = _mm256_setr_epi64x(p4[0], p3[0], p2[0], r0);
    const __m256i F1 = _mm256_setr_epi64x(p4[1], p3[1], p2[1], r1);
    const __m256i F2 = _mm256_setr_epi64x(p4[2], p3[2], p2[2], r2);
    const __m256i F3 = _mm256_setr_epi64x(p4[3], p3[3], p2[3], r3);
    const __m256i F4 = _mm256_setr_epi64x(p4[4], p3[4], p2[4], r4);
    const __m256i G1 = _mm256_add_epi64(F1, _mm256_slli_epi64(F1, 2));
    const __m256i G2 = _mm256_add_epi64(F2, _mm256_slli_epi64(F2, 2));
    const __m256i G3 = _mm256_add_epi64(F3, _mm256_slli_epi64(F3, 2));
    const __m256i G4 = _mm256_add_epi64(F4, _mm256_slli_epi64(F4, 2));
    __m256i D0 = _mm256_add_epi64(_mm256_add_epi64(_mm256_mul_epu32(H0, F0), _mm256_mul_epu32(H1, G4)),
                 _mm256_add_epi64(_mm256_add_epi64(_mm256_mul_epu32(H2, G3), _mm256_mul_epu32(H3, G2)), _mm256_mul_epu32(H4, G1)));
    __m256i D1 = _mm256_add_epi64(_mm256_add_epi64(_mm256_mul_epu32(H0, F1), _mm256_mul_epu32(H1, F0)),
                 _mm256_add_epi64(_mm256_add_epi64(_mm256_mul_epu32(H2, G4), _mm256_mul_epu32(H3, G3)), _mm256_mul_epu32(H4, G2)));
    __m256i D2 = _mm256_add_epi64(_mm256_add_epi64(_mm256_mul_epu32(H0, F2), _mm256_mul_epu32(H1, F1)),
                 _mm256_add_epi64(_mm256_add_epi64(_mm256_mul_epu32(H2, F0), _mm256_mul_epu32(H3, G4)), _mm256_mul_epu32(H4, G3)));
    __m256i D3 = _mm256_add_epi64(_mm256_add_epi64(_mm256_mul_epu32(H0, F3), _mm256_mul_epu32(H1, F2)),
                 _mm256_add_epi64(_mm256_add_epi64(_mm256_mul_epu32(H2, F1), _mm256_mul_epu32(H3, F0)), _mm256_mul_epu32(H4, G4)));
    __m256i D4 = _mm256_add_epi64(_mm256_add_epi64(_mm256_mul_epu32(H0, F4), _mm256_mul_epu32(H1, F3)),
                 _mm256_add_epi64(_mm256_add_epi64(_mm256_mul_epu32(H2, F2), _mm256_mul_epu32(H3, F1)), _mm256_mul_epu32(H4, F0)));
    uint64_t t[4];
    #define VERIN_HSUM4(V, DST) do { _mm256_storeu_si256((__m256i*)t, (V)); (DST) = t[0] + t[1] + t[2] + t[3]; } while (0)
    uint64_t d0, d1, d2, d3, d4, c;
    VERIN_HSUM4(D0, d0); VERIN_HSUM4(D1, d1); VERIN_HSUM4(D2, d2); VERIN_HSUM4(D3, d3); VERIN_HSUM4(D4, d4);
    #undef VERIN_HSUM4
    c = d0 >> 26; h0 = (uint32_t)d0 & 0x3ffffffu; d1 += c;
    c = d1 >> 26; h1 = (uint32_t)d1 & 0x3ffffffu; d2 += c;
    c = d2 >> 26; h2 = (uint32_t)d2 & 0x3ffffffu; d3 += c;
    c = d3 >> 26; h3 = (uint32_t)d3 & 0x3ffffffu; d4 += c;
    c = d4 >> 26; h4 = (uint32_t)d4 & 0x3ffffffu;
    uint64_t u0 = (uint64_t)h0 + c * 5ULL;
    c = u0 >> 26; h0 = (uint32_t)u0 & 0x3ffffffu;
    uint64_t u1 = (uint64_t)h1 + c;
    c = u1 >> 26; h1 = (uint32_t)u1 & 0x3ffffffu;
    h2 += (uint32_t)c;
  }
#endif
  while (bytes >= 16) {
    uint32_t t0, t1, t2, t3;
    memcpy(&t0, m, 4); memcpy(&t1, m+4, 4); memcpy(&t2, m+8, 4); memcpy(&t3, m+12, 4);
    h0 += t0 & 0x3ffffffu;
    h1 += ((t0 >> 26) | (t1 << 6)) & 0x3ffffffu;
    h2 += ((t1 >> 20) | (t2 << 12)) & 0x3ffffffu;
    h3 += ((t2 >> 14) | (t3 << 18)) & 0x3ffffffu;
    h4 += (t3 >> 8) | hibit;
    uint64_t d0 = (uint64_t)h0*r0 + (uint64_t)h1*s4 + (uint64_t)h2*s3 + (uint64_t)h3*s2 + (uint64_t)h4*s1;
    uint64_t d1 = (uint64_t)h0*r1 + (uint64_t)h1*r0 + (uint64_t)h2*s4 + (uint64_t)h3*s3 + (uint64_t)h4*s2;
    uint64_t d2 = (uint64_t)h0*r2 + (uint64_t)h1*r1 + (uint64_t)h2*r0 + (uint64_t)h3*s4 + (uint64_t)h4*s3;
    uint64_t d3 = (uint64_t)h0*r3 + (uint64_t)h1*r2 + (uint64_t)h2*r1 + (uint64_t)h3*r0 + (uint64_t)h4*s4;
    uint64_t d4 = (uint64_t)h0*r4 + (uint64_t)h1*r3 + (uint64_t)h2*r2 + (uint64_t)h3*r1 + (uint64_t)h4*r0;
    uint32_t c;
    c = (uint32_t)(d0 >> 26); h0 = (uint32_t)d0 & 0x3ffffffu; d1 += c;
    c = (uint32_t)(d1 >> 26); h1 = (uint32_t)d1 & 0x3ffffffu; d2 += c;
    c = (uint32_t)(d2 >> 26); h2 = (uint32_t)d2 & 0x3ffffffu; d3 += c;
    c = (uint32_t)(d3 >> 26); h3 = (uint32_t)d3 & 0x3ffffffu; d4 += c;
    c = (uint32_t)(d4 >> 26); h4 = (uint32_t)d4 & 0x3ffffffu; h0 += c * 5;
    c = h0 >> 26; h0 &= 0x3ffffffu; h1 += c;
    m += 16; bytes -= 16;
  }
  st->h[0]=h0; st->h[1]=h1; st->h[2]=h2; st->h[3]=h3; st->h[4]=h4;
}

static void verin_poly1305_update(VerinPoly1305* st, const uint8_t* m, size_t bytes) {
  if (st->leftover > 0) {
    size_t want = 16 - st->leftover;
    if (want > bytes) want = bytes;
    memcpy(st->buf + st->leftover, m, want);
    bytes -= want; m += want; st->leftover += want;
    if (st->leftover < 16) return;
    verin_poly1305_blocks(st, st->buf, 16, 1u << 24);
    st->leftover = 0;
  }
  if (bytes >= 16) {
    size_t full = bytes & ~(size_t)15;
    verin_poly1305_blocks(st, m, full, 1u << 24);
    m += full; bytes -= full;
  }
  if (bytes > 0) { memcpy(st->buf, m, bytes); st->leftover = bytes; }
}

static void verin_poly1305_finish(VerinPoly1305* st, uint8_t mac[16]) {
  if (st->leftover > 0) {
    st->buf[st->leftover] = 1;
    for (size_t i = st->leftover + 1; i < 16; i++) st->buf[i] = 0;
    verin_poly1305_blocks(st, st->buf, 16, 0);
  }
  uint32_t h0=st->h[0], h1=st->h[1], h2=st->h[2], h3=st->h[3], h4=st->h[4], c;
  c = h1 >> 26; h1 &= 0x3ffffffu; h2 += c;
  c = h2 >> 26; h2 &= 0x3ffffffu; h3 += c;
  c = h3 >> 26; h3 &= 0x3ffffffu; h4 += c;
  c = h4 >> 26; h4 &= 0x3ffffffu; h0 += c * 5;
  c = h0 >> 26; h0 &= 0x3ffffffu; h1 += c;
  uint32_t g0 = h0 + 5; c = g0 >> 26; g0 &= 0x3ffffffu;
  uint32_t g1 = h1 + c; c = g1 >> 26; g1 &= 0x3ffffffu;
  uint32_t g2 = h2 + c; c = g2 >> 26; g2 &= 0x3ffffffu;
  uint32_t g3 = h3 + c; c = g3 >> 26; g3 &= 0x3ffffffu;
  uint32_t g4 = h4 + c - (1u << 26);
  uint32_t mask = (g4 >> 31) - 1u;
  g0 &= mask; g1 &= mask; g2 &= mask; g3 &= mask; g4 &= mask;
  mask = ~mask;
  h0 = (h0 & mask) | g0; h1 = (h1 & mask) | g1; h2 = (h2 & mask) | g2; h3 = (h3 & mask) | g3; h4 = (h4 & mask) | g4;
  uint64_t f;
  f = (uint64_t)((h0) | (h1 << 26)) + st->pad[0]; h0 = (uint32_t)f;
  f = (uint64_t)((h1 >> 6) | (h2 << 20)) + st->pad[1] + (f >> 32); h1 = (uint32_t)f;
  f = (uint64_t)((h2 >> 12) | (h3 << 14)) + st->pad[2] + (f >> 32); h2 = (uint32_t)f;
  f = (uint64_t)((h3 >> 18) | (h4 << 8)) + st->pad[3] + (f >> 32); h3 = (uint32_t)f;
  memcpy(mac, &h0, 4); memcpy(mac+4, &h1, 4); memcpy(mac+8, &h2, 4); memcpy(mac+12, &h3, 4);
}

static void verin_chacha20_poly1305_tag(const uint8_t key[32], const uint8_t nonce[12],
                                     const uint8_t* aad, size_t aad_len, const uint8_t* ct, size_t ct_len, uint8_t tag[16]) {
  uint8_t otk[64];
  verin_chacha20_block(key, 0, nonce, otk);
  VerinPoly1305 poly; verin_poly1305_init(&poly, otk);
  static const uint8_t Z[16] = {0};
  if (aad_len > 0) { verin_poly1305_update(&poly, aad, aad_len); if (aad_len & 15) verin_poly1305_update(&poly, Z, 16 - (aad_len & 15)); }
  if (ct_len > 0) { verin_poly1305_update(&poly, ct, ct_len); if (ct_len & 15) verin_poly1305_update(&poly, Z, 16 - (ct_len & 15)); }
  uint64_t lens[2] = { (uint64_t)aad_len, (uint64_t)ct_len };
  verin_poly1305_update(&poly, (const uint8_t*)lens, 16);
  verin_poly1305_finish(&poly, tag);
}

/* --- 2f. AES-256-GCM AEAD (NIST SP 800-38D) --- */
static const uint8_t VERIN_AES_SBOX[256] = {
  0x63,0x7c,0x77,0x7b,0xf2,0x6b,0x6f,0xc5,0x30,0x01,0x67,0x2b,0xfe,0xd7,0xab,0x76,
  0xca,0x82,0xc9,0x7d,0xfa,0x59,0x47,0xf0,0xad,0xd4,0xa2,0xaf,0x9c,0xa4,0x72,0xc0,
  0xb7,0xfd,0x93,0x26,0x36,0x3f,0xf7,0xcc,0x34,0xa5,0xe5,0xf1,0x71,0xd8,0x31,0x15,
  0x04,0xc7,0x23,0xc3,0x18,0x96,0x05,0x9a,0x07,0x12,0x80,0xe2,0xeb,0x27,0xb2,0x75,
  0x09,0x83,0x2c,0x1a,0x1b,0x6e,0x5a,0xa0,0x52,0x3b,0xd6,0xb3,0x29,0xe3,0x2f,0x84,
  0x53,0xd1,0x00,0xed,0x20,0xfc,0xb1,0x5b,0x6a,0xcb,0xbe,0x39,0x4a,0x4c,0x58,0xcf,
  0xd0,0xef,0xaa,0xfb,0x43,0x4d,0x33,0x85,0x45,0xf9,0x02,0x7f,0x50,0x3c,0x9f,0xa8,
  0x51,0xa3,0x40,0x8f,0x92,0x9d,0x38,0xf5,0xbc,0xb6,0xda,0x21,0x10,0xff,0xf3,0xd2,
  0xcd,0x0c,0x13,0xec,0x5f,0x97,0x44,0x17,0xc4,0xa7,0x7e,0x3d,0x64,0x5d,0x19,0x73,
  0x60,0x81,0x4f,0xdc,0x22,0x2a,0x90,0x88,0x46,0xee,0xb8,0x14,0xde,0x5e,0x0b,0xdb,
  0xe0,0x32,0x3a,0x0a,0x49,0x06,0x24,0x5c,0xc2,0xd3,0xac,0x62,0x91,0x95,0xe4,0x79,
  0xe7,0xc8,0x37,0x6d,0x8d,0xd5,0x4e,0xa9,0x6c,0x56,0xf4,0xea,0x65,0x7a,0xae,0x08,
  0xba,0x78,0x25,0x2e,0x1c,0xa6,0xb4,0xc6,0xe8,0xdd,0x74,0x1f,0x4b,0xbd,0x8b,0x8a,
  0x70,0x3e,0xb5,0x66,0x48,0x03,0xf6,0x0e,0x61,0x35,0x57,0xb9,0x86,0xc1,0x1d,0x9e,
  0xe1,0xf8,0x98,0x11,0x69,0xd9,0x8e,0x94,0x9b,0x1e,0x87,0xe9,0xce,0x55,0x28,0xdf,
  0x8c,0xa1,0x89,0x0d,0xbf,0xe6,0x42,0x68,0x41,0x99,0x2d,0x0f,0xb0,0x54,0xbb,0x16
};

#if !defined(__AES__)
static inline uint8_t verin_xtime(uint8_t x) { return (uint8_t)((x << 1) ^ ((x & 0x80) ? 0x1b : 0)); }
#endif

static void verin_aes256_expand(const uint8_t key[32], uint8_t rk[240]) {
  static const uint8_t RCON[8] = { 0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80 };
  memcpy(rk, key, 32);
  int rcon_i = 0;
  for (int i = 32; i < 240; i += 4) {
    uint8_t t[4]; memcpy(t, rk + i - 4, 4);
    if ((i & 31) == 0) {
      uint8_t tmp = t[0];
      t[0] = VERIN_AES_SBOX[t[1]] ^ RCON[rcon_i++];
      t[1] = VERIN_AES_SBOX[t[2]]; t[2] = VERIN_AES_SBOX[t[3]]; t[3] = VERIN_AES_SBOX[tmp];
    } else if ((i & 31) == 16) {
      for (int k = 0; k < 4; k++) t[k] = VERIN_AES_SBOX[t[k]];
    }
    for (int k = 0; k < 4; k++) rk[i + k] = rk[i - 32 + k] ^ t[k];
  }
}

static void verin_aes256_enc_block(const uint8_t rk[240], const uint8_t in[16], uint8_t out[16]) {
#if defined(__AES__)
  __m128i m = _mm_xor_si128(_mm_loadu_si128((const __m128i*)in), _mm_loadu_si128((const __m128i*)rk));
  for (int r = 1; r < 14; r++) {
    m = _mm_aesenc_si128(m, _mm_loadu_si128((const __m128i*)(rk + r * 16)));
  }
  m = _mm_aesenclast_si128(m, _mm_loadu_si128((const __m128i*)(rk + 14 * 16)));
  _mm_storeu_si128((__m128i*)out, m);
#else
  uint8_t s[16];
  for (int i = 0; i < 16; i++) s[i] = in[i] ^ rk[i];
  for (int r = 1; r <= 14; r++) {
    uint8_t t[16];
    /* SubBytes + ShiftRows */
    t[0]=VERIN_AES_SBOX[s[0]];  t[1]=VERIN_AES_SBOX[s[5]];  t[2]=VERIN_AES_SBOX[s[10]]; t[3]=VERIN_AES_SBOX[s[15]];
    t[4]=VERIN_AES_SBOX[s[4]];  t[5]=VERIN_AES_SBOX[s[9]];  t[6]=VERIN_AES_SBOX[s[14]]; t[7]=VERIN_AES_SBOX[s[3]];
    t[8]=VERIN_AES_SBOX[s[8]];  t[9]=VERIN_AES_SBOX[s[13]]; t[10]=VERIN_AES_SBOX[s[2]]; t[11]=VERIN_AES_SBOX[s[7]];
    t[12]=VERIN_AES_SBOX[s[12]]; t[13]=VERIN_AES_SBOX[s[1]]; t[14]=VERIN_AES_SBOX[s[6]]; t[15]=VERIN_AES_SBOX[s[11]];
    if (r < 14) {
      for (int c = 0; c < 4; c++) {
        uint8_t a0=t[c*4], a1=t[c*4+1], a2=t[c*4+2], a3=t[c*4+3];
        uint8_t xr = a0^a1^a2^a3;
        s[c*4]   = a0 ^ xr ^ verin_xtime(a0 ^ a1);
        s[c*4+1] = a1 ^ xr ^ verin_xtime(a1 ^ a2);
        s[c*4+2] = a2 ^ xr ^ verin_xtime(a2 ^ a3);
        s[c*4+3] = a3 ^ xr ^ verin_xtime(a3 ^ a0);
      }
    } else memcpy(s, t, 16);
    for (int i = 0; i < 16; i++) s[i] ^= rk[r * 16 + i];
  }
  memcpy(out, s, 16);
#endif
}

#if defined(__PCLMUL__) && defined(__SSSE3__)
static inline __m128i verin_ghash_reduce_v128(__m128i t3, __m128i t6) {
  /* Shift 256-bit product left by 1 bit for GCM reflected bit order */
  __m128i t7 = _mm_srli_epi32(t3, 31);
  __m128i t8 = _mm_srli_epi32(t6, 31);
  t3 = _mm_slli_epi32(t3, 1);
  t6 = _mm_slli_epi32(t6, 1);
  __m128i t9 = _mm_srli_si128(t7, 12);
  t8 = _mm_slli_si128(t8, 4);
  t7 = _mm_slli_si128(t7, 4);
  t3 = _mm_or_si128(t3, t7);
  t6 = _mm_or_si128(t6, t8);
  t6 = _mm_or_si128(t6, t9);
  /* Two-phase fast reduction mod x^128 + x^127 + x^126 + x^121 + 1 */
  t7 = _mm_slli_epi32(t3, 31);
  t8 = _mm_slli_epi32(t3, 30);
  t9 = _mm_slli_epi32(t3, 25);
  t7 = _mm_xor_si128(t7, _mm_xor_si128(t8, t9));
  t8 = _mm_srli_si128(t7, 4);
  t7 = _mm_slli_si128(t7, 12);
  t3 = _mm_xor_si128(t3, t7);
  __m128i t2 = _mm_srli_epi32(t3, 1);
  __m128i t4 = _mm_srli_epi32(t3, 2);
  __m128i t5 = _mm_srli_epi32(t3, 7);
  t2 = _mm_xor_si128(_mm_xor_si128(t2, t4), _mm_xor_si128(t5, t8));
  t3 = _mm_xor_si128(t3, t2);
  return _mm_xor_si128(t6, t3);
}

static inline __m128i verin_ghash_mul_v128(__m128i a, __m128i b) {
  __m128i t3 = _mm_clmulepi64_si128(a, b, 0x00);
  __m128i t6 = _mm_clmulepi64_si128(a, b, 0x11);
  __m128i ax = _mm_xor_si128(a, _mm_srli_si128(a, 8));
  __m128i bx = _mm_xor_si128(b, _mm_srli_si128(b, 8));
  __m128i mid = _mm_xor_si128(_mm_clmulepi64_si128(ax, bx, 0x00), _mm_xor_si128(t3, t6));
  t3 = _mm_xor_si128(t3, _mm_slli_si128(mid, 8));
  t6 = _mm_xor_si128(t6, _mm_srli_si128(mid, 8));
  return verin_ghash_reduce_v128(t3, t6);
}
#else
static void verin_ghash_mul(const uint8_t X[16], const uint8_t Y[16], uint8_t out[16]) {
  uint8_t Z[16] = {0}, V[16];
  memcpy(V, Y, 16);
  for (int i = 0; i < 128; i++) {
    uint8_t bit = (X[i >> 3] >> (7 - (i & 7))) & 1u;
    uint8_t mask = (uint8_t)(0u - bit);
    for (int k = 0; k < 16; k++) Z[k] ^= V[k] & mask;
    uint8_t lsb = V[15] & 1u;
    for (int k = 15; k > 0; k--) V[k] = (uint8_t)((V[k] >> 1) | (V[k - 1] << 7));
    V[0] >>= 1;
    V[0] ^= (uint8_t)(0xe1u & (0u - lsb));
  }
  memcpy(out, Z, 16);
}
#endif

static void verin_ghash_update(const uint8_t H[16], uint8_t Y[16], const uint8_t* data, size_t len) {
#if defined(__PCLMUL__) && defined(__SSSE3__)
  const __m128i bswap = _mm_setr_epi8(15,14,13,12,11,10,9,8,7,6,5,4,3,2,1,0);
  __m128i vh = _mm_shuffle_epi8(_mm_loadu_si128((const __m128i*)H), bswap);
  __m128i vy = _mm_shuffle_epi8(_mm_loadu_si128((const __m128i*)Y), bswap);
  size_t pos = 0;
  /* Bet 125: 4-block aggregated Karatsuba PCLMULQDQ GHASH (1 reduction per 64B!) */
  if (len >= 64) {
    __m128i h1 = vh;
    __m128i h2 = verin_ghash_mul_v128(h1, h1);
    __m128i h3 = verin_ghash_mul_v128(h2, h1);
    __m128i h4 = verin_ghash_mul_v128(h2, h2);
    __m128i hx1 = _mm_xor_si128(h1, _mm_srli_si128(h1, 8));
    __m128i hx2 = _mm_xor_si128(h2, _mm_srli_si128(h2, 8));
    __m128i hx3 = _mm_xor_si128(h3, _mm_srli_si128(h3, 8));
    __m128i hx4 = _mm_xor_si128(h4, _mm_srli_si128(h4, 8));
    for (; pos + 64 <= len; pos += 64) {
      __m128i d0 = _mm_xor_si128(vy, _mm_shuffle_epi8(_mm_loadu_si128((const __m128i*)(data + pos + 0)), bswap));
      __m128i d1 = _mm_shuffle_epi8(_mm_loadu_si128((const __m128i*)(data + pos + 16)), bswap);
      __m128i d2 = _mm_shuffle_epi8(_mm_loadu_si128((const __m128i*)(data + pos + 32)), bswap);
      __m128i d3 = _mm_shuffle_epi8(_mm_loadu_si128((const __m128i*)(data + pos + 48)), bswap);
      __m128i lo = _mm_xor_si128(
        _mm_xor_si128(_mm_clmulepi64_si128(d0, h4, 0x00), _mm_clmulepi64_si128(d1, h3, 0x00)),
        _mm_xor_si128(_mm_clmulepi64_si128(d2, h2, 0x00), _mm_clmulepi64_si128(d3, h1, 0x00))
      );
      __m128i hi = _mm_xor_si128(
        _mm_xor_si128(_mm_clmulepi64_si128(d0, h4, 0x11), _mm_clmulepi64_si128(d1, h3, 0x11)),
        _mm_xor_si128(_mm_clmulepi64_si128(d2, h2, 0x11), _mm_clmulepi64_si128(d3, h1, 0x11))
      );
      __m128i d0x = _mm_xor_si128(d0, _mm_srli_si128(d0, 8));
      __m128i d1x = _mm_xor_si128(d1, _mm_srli_si128(d1, 8));
      __m128i d2x = _mm_xor_si128(d2, _mm_srli_si128(d2, 8));
      __m128i d3x = _mm_xor_si128(d3, _mm_srli_si128(d3, 8));
      __m128i mid = _mm_xor_si128(
        _mm_xor_si128(_mm_clmulepi64_si128(d0x, hx4, 0x00), _mm_clmulepi64_si128(d1x, hx3, 0x00)),
        _mm_xor_si128(_mm_clmulepi64_si128(d2x, hx2, 0x00), _mm_clmulepi64_si128(d3x, hx1, 0x00))
      );
      mid = _mm_xor_si128(mid, _mm_xor_si128(lo, hi));
      lo = _mm_xor_si128(lo, _mm_slli_si128(mid, 8));
      hi = _mm_xor_si128(hi, _mm_srli_si128(mid, 8));
      vy = verin_ghash_reduce_v128(lo, hi);
    }
  }
  for (; pos + 16 <= len; pos += 16) {
    __m128i vd = _mm_shuffle_epi8(_mm_loadu_si128((const __m128i*)(data + pos)), bswap);
    vy = verin_ghash_mul_v128(_mm_xor_si128(vy, vd), vh);
  }
  if (pos < len) {
    uint8_t blk[16] = {0};
    memcpy(blk, data + pos, len - pos);
    __m128i vd = _mm_shuffle_epi8(_mm_loadu_si128((const __m128i*)blk), bswap);
    vy = verin_ghash_mul_v128(_mm_xor_si128(vy, vd), vh);
  }
  _mm_storeu_si128((__m128i*)Y, _mm_shuffle_epi8(vy, bswap));
#else
  for (size_t pos = 0; pos < len; pos += 16) {
    size_t n = (len - pos) < 16 ? (len - pos) : 16;
    for (size_t i = 0; i < n; i++) Y[i] ^= data[pos + i];
    verin_ghash_mul(Y, H, Y);
  }
#endif
}

static void verin_aes256_gcm_crypt(const uint8_t rk[240], const uint8_t nonce[12], const uint8_t* in, uint8_t* out, size_t len) {
  uint8_t ctr[16]; memcpy(ctr, nonce, 12); ctr[12]=0; ctr[13]=0; ctr[14]=0; ctr[15]=1;
  uint32_t c = 1u;
  size_t pos = 0;
#if defined(__AES__) && defined(__SSSE3__)
  __m128i k[15];
  for (int r = 0; r < 15; r++) k[r] = _mm_loadu_si128((const __m128i*)(rk + r * 16));
  const __m128i bswap_ctr = _mm_setr_epi8(0,1,2,3, 4,5,6,7, 8,9,10,11, 15,14,13,12);
  const __m128i one = _mm_setr_epi32(0, 0, 0, 1);
  __m128i vctr = _mm_shuffle_epi8(_mm_loadu_si128((const __m128i*)ctr), bswap_ctr);
  for (; pos + 128 <= len; pos += 128) {
    __m128i c0 = _mm_add_epi32(vctr, one);
    __m128i c1 = _mm_add_epi32(c0, one);
    __m128i c2 = _mm_add_epi32(c1, one);
    __m128i c3 = _mm_add_epi32(c2, one);
    __m128i c4 = _mm_add_epi32(c3, one);
    __m128i c5 = _mm_add_epi32(c4, one);
    __m128i c6 = _mm_add_epi32(c5, one);
    __m128i c7 = _mm_add_epi32(c6, one);
    vctr = c7; c += 8u;
    __m128i m0 = _mm_xor_si128(_mm_shuffle_epi8(c0, bswap_ctr), k[0]);
    __m128i m1 = _mm_xor_si128(_mm_shuffle_epi8(c1, bswap_ctr), k[0]);
    __m128i m2 = _mm_xor_si128(_mm_shuffle_epi8(c2, bswap_ctr), k[0]);
    __m128i m3 = _mm_xor_si128(_mm_shuffle_epi8(c3, bswap_ctr), k[0]);
    __m128i m4 = _mm_xor_si128(_mm_shuffle_epi8(c4, bswap_ctr), k[0]);
    __m128i m5 = _mm_xor_si128(_mm_shuffle_epi8(c5, bswap_ctr), k[0]);
    __m128i m6 = _mm_xor_si128(_mm_shuffle_epi8(c6, bswap_ctr), k[0]);
    __m128i m7 = _mm_xor_si128(_mm_shuffle_epi8(c7, bswap_ctr), k[0]);
    for (int r = 1; r < 14; r++) {
      m0 = _mm_aesenc_si128(m0, k[r]); m1 = _mm_aesenc_si128(m1, k[r]);
      m2 = _mm_aesenc_si128(m2, k[r]); m3 = _mm_aesenc_si128(m3, k[r]);
      m4 = _mm_aesenc_si128(m4, k[r]); m5 = _mm_aesenc_si128(m5, k[r]);
      m6 = _mm_aesenc_si128(m6, k[r]); m7 = _mm_aesenc_si128(m7, k[r]);
    }
    m0 = _mm_aesenclast_si128(m0, k[14]); m1 = _mm_aesenclast_si128(m1, k[14]);
    m2 = _mm_aesenclast_si128(m2, k[14]); m3 = _mm_aesenclast_si128(m3, k[14]);
    m4 = _mm_aesenclast_si128(m4, k[14]); m5 = _mm_aesenclast_si128(m5, k[14]);
    m6 = _mm_aesenclast_si128(m6, k[14]); m7 = _mm_aesenclast_si128(m7, k[14]);
    _mm_storeu_si128((__m128i*)(out + pos +   0), _mm_xor_si128(m0, _mm_loadu_si128((const __m128i*)(in + pos +   0))));
    _mm_storeu_si128((__m128i*)(out + pos +  16), _mm_xor_si128(m1, _mm_loadu_si128((const __m128i*)(in + pos +  16))));
    _mm_storeu_si128((__m128i*)(out + pos +  32), _mm_xor_si128(m2, _mm_loadu_si128((const __m128i*)(in + pos +  32))));
    _mm_storeu_si128((__m128i*)(out + pos +  48), _mm_xor_si128(m3, _mm_loadu_si128((const __m128i*)(in + pos +  48))));
    _mm_storeu_si128((__m128i*)(out + pos +  64), _mm_xor_si128(m4, _mm_loadu_si128((const __m128i*)(in + pos +  64))));
    _mm_storeu_si128((__m128i*)(out + pos +  80), _mm_xor_si128(m5, _mm_loadu_si128((const __m128i*)(in + pos +  80))));
    _mm_storeu_si128((__m128i*)(out + pos +  96), _mm_xor_si128(m6, _mm_loadu_si128((const __m128i*)(in + pos +  96))));
    _mm_storeu_si128((__m128i*)(out + pos + 112), _mm_xor_si128(m7, _mm_loadu_si128((const __m128i*)(in + pos + 112))));
  }
  for (; pos + 64 <= len; pos += 64) {
    __m128i c0 = _mm_add_epi32(vctr, one);
    __m128i c1 = _mm_add_epi32(c0, one);
    __m128i c2 = _mm_add_epi32(c1, one);
    __m128i c3 = _mm_add_epi32(c2, one);
    vctr = c3; c += 4u;
    __m128i m0 = _mm_xor_si128(_mm_shuffle_epi8(c0, bswap_ctr), k[0]);
    __m128i m1 = _mm_xor_si128(_mm_shuffle_epi8(c1, bswap_ctr), k[0]);
    __m128i m2 = _mm_xor_si128(_mm_shuffle_epi8(c2, bswap_ctr), k[0]);
    __m128i m3 = _mm_xor_si128(_mm_shuffle_epi8(c3, bswap_ctr), k[0]);
    for (int r = 1; r < 14; r++) {
      m0 = _mm_aesenc_si128(m0, k[r]); m1 = _mm_aesenc_si128(m1, k[r]);
      m2 = _mm_aesenc_si128(m2, k[r]); m3 = _mm_aesenc_si128(m3, k[r]);
    }
    m0 = _mm_aesenclast_si128(m0, k[14]); m1 = _mm_aesenclast_si128(m1, k[14]);
    m2 = _mm_aesenclast_si128(m2, k[14]); m3 = _mm_aesenclast_si128(m3, k[14]);
    _mm_storeu_si128((__m128i*)(out + pos +  0), _mm_xor_si128(m0, _mm_loadu_si128((const __m128i*)(in + pos +  0))));
    _mm_storeu_si128((__m128i*)(out + pos + 16), _mm_xor_si128(m1, _mm_loadu_si128((const __m128i*)(in + pos + 16))));
    _mm_storeu_si128((__m128i*)(out + pos + 32), _mm_xor_si128(m2, _mm_loadu_si128((const __m128i*)(in + pos + 32))));
    _mm_storeu_si128((__m128i*)(out + pos + 48), _mm_xor_si128(m3, _mm_loadu_si128((const __m128i*)(in + pos + 48))));
  }
#endif
  for (; pos < len; pos += 16) {
    c++;
    ctr[12]=(uint8_t)(c>>24); ctr[13]=(uint8_t)(c>>16); ctr[14]=(uint8_t)(c>>8); ctr[15]=(uint8_t)c;
    uint8_t ks[16]; verin_aes256_enc_block(rk, ctr, ks);
    size_t n = (len - pos) < 16 ? (len - pos) : 16;
    for (size_t i = 0; i < n; i++) out[pos + i] = in[pos + i] ^ ks[i];
  }
}

static void verin_aes256_gcm_tag(const uint8_t rk[240], const uint8_t nonce[12],
                              const uint8_t* aad, size_t aad_len, const uint8_t* ct, size_t ct_len, uint8_t tag[16]) {
  uint8_t H[16], Z[16] = {0}, Y[16] = {0};
  verin_aes256_enc_block(rk, Z, H);
  if (aad_len > 0) verin_ghash_update(H, Y, aad, aad_len);
  if (ct_len > 0) verin_ghash_update(H, Y, ct, ct_len);
  uint8_t lens[16];
  uint64_t ab = (uint64_t)aad_len * 8ULL, cb = (uint64_t)ct_len * 8ULL;
  for (int i = 0; i < 8; i++) { lens[i] = (uint8_t)(ab >> (56 - i * 8)); lens[8 + i] = (uint8_t)(cb >> (56 - i * 8)); }
  verin_ghash_update(H, Y, lens, 16);
  uint8_t j0[16]; memcpy(j0, nonce, 12); j0[12]=0; j0[13]=0; j0[14]=0; j0[15]=1;
  uint8_t s0[16]; verin_aes256_enc_block(rk, j0, s0);
  for (int i = 0; i < 16; i++) tag[i] = Y[i] ^ s0[i];
}

/* --- 2g. Curve25519: X25519 (RFC 7748) & Ed25519 (RFC 8032) --- */
typedef int64_t verin_fe[16]; /* TweetNaCl-style 16x16-bit limbs mod 2^255-19 */

static void verin_fe_car(verin_fe o) {
  for (int i = 0; i < 15; i++) {
    o[i] += (1LL << 16);
    int64_t c = o[i] >> 16;
    o[i + 1] += c - 1;
    o[i] -= (int64_t)((uint64_t)c << 16);
  }
  o[15] += (1LL << 16);
  int64_t c = o[15] >> 16;
  o[0] += 38 * (c - 1);
  o[15] -= (int64_t)((uint64_t)c << 16);
}
static void verin_fe_sel(verin_fe p, verin_fe q, int b) {
  int64_t c = ~(int64_t)(b - 1);
#if defined(__AVX2__)
  __m256i vc = _mm256_set1_epi64x(c);
  for (int i = 0; i < 16; i += 4) {
    __m256i vp = _mm256_loadu_si256((const __m256i*)(p + i));
    __m256i vq = _mm256_loadu_si256((const __m256i*)(q + i));
    __m256i vt = _mm256_and_si256(vc, _mm256_xor_si256(vp, vq));
    _mm256_storeu_si256((__m256i*)(p + i), _mm256_xor_si256(vp, vt));
    _mm256_storeu_si256((__m256i*)(q + i), _mm256_xor_si256(vq, vt));
  }
#else
  for (int i = 0; i < 16; i++) { int64_t t = c & (p[i] ^ q[i]); p[i] ^= t; q[i] ^= t; }
#endif
}
static void verin_fe_pack(uint8_t o[32], const verin_fe n) {
  verin_fe m, t; memcpy(t, n, sizeof(t));
  verin_fe_car(t); verin_fe_car(t); verin_fe_car(t);
  for (int j = 0; j < 2; j++) {
    m[0] = t[0] - 0xffed;
    for (int i = 1; i < 15; i++) { m[i] = t[i] - 0xffff - ((m[i - 1] >> 16) & 1); m[i - 1] &= 0xffff; }
    m[15] = t[15] - 0x7fff - ((m[14] >> 16) & 1);
    int b = (int)((m[15] >> 16) & 1);
    m[14] &= 0xffff;
    verin_fe_sel(t, m, 1 - b);
  }
  for (int i = 0; i < 16; i++) { o[2 * i] = (uint8_t)(t[i] & 0xff); o[2 * i + 1] = (uint8_t)(t[i] >> 8); }
}
static void verin_fe_unpack(verin_fe o, const uint8_t n[32]) {
  for (int i = 0; i < 16; i++) o[i] = (int64_t)n[2 * i] + ((int64_t)n[2 * i + 1] << 8);
  o[15] &= 0x7fff;
}
static void verin_fe_add(verin_fe o, const verin_fe a, const verin_fe b) {
#if defined(__AVX2__)
  for (int i = 0; i < 16; i += 4)
    _mm256_storeu_si256((__m256i*)(o + i), _mm256_add_epi64(_mm256_loadu_si256((const __m256i*)(a + i)), _mm256_loadu_si256((const __m256i*)(b + i))));
#else
  for (int i = 0; i < 16; i++) o[i] = a[i] + b[i];
#endif
}
static void verin_fe_sub(verin_fe o, const verin_fe a, const verin_fe b) {
#if defined(__AVX2__)
  for (int i = 0; i < 16; i += 4)
    _mm256_storeu_si256((__m256i*)(o + i), _mm256_sub_epi64(_mm256_loadu_si256((const __m256i*)(a + i)), _mm256_loadu_si256((const __m256i*)(b + i))));
#else
  for (int i = 0; i < 16; i++) o[i] = a[i] - b[i];
#endif
}
static void verin_fe_mul(verin_fe o, const verin_fe a, const verin_fe b) {
#if defined(__AVX2__)
  int64_t bb[32];
  const __m256i v38 = _mm256_set1_epi64x(38);
  for (int j = 0; j < 16; j += 4) {
    __m256i vb = _mm256_loadu_si256((const __m256i*)(b + j));
    _mm256_storeu_si256((__m256i*)(bb + 16 + j), vb);
    _mm256_storeu_si256((__m256i*)(bb + j), _mm256_mul_epi32(vb, v38));
  }
  __m256i t0 = _mm256_setzero_si256(), t1 = _mm256_setzero_si256(),
          t2 = _mm256_setzero_si256(), t3 = _mm256_setzero_si256();
  for (int i = 0; i < 16; i++) {
    __m256i va = _mm256_set1_epi64x(a[i]);
    const int64_t* bp = bb + (16 - i);
    t0 = _mm256_add_epi64(t0, _mm256_mul_epi32(va, _mm256_loadu_si256((const __m256i*)(bp + 0))));
    t1 = _mm256_add_epi64(t1, _mm256_mul_epi32(va, _mm256_loadu_si256((const __m256i*)(bp + 4))));
    t2 = _mm256_add_epi64(t2, _mm256_mul_epi32(va, _mm256_loadu_si256((const __m256i*)(bp + 8))));
    t3 = _mm256_add_epi64(t3, _mm256_mul_epi32(va, _mm256_loadu_si256((const __m256i*)(bp + 12))));
  }
  _mm256_storeu_si256((__m256i*)(o + 0), t0);
  _mm256_storeu_si256((__m256i*)(o + 4), t1);
  _mm256_storeu_si256((__m256i*)(o + 8), t2);
  _mm256_storeu_si256((__m256i*)(o + 12), t3);
  verin_fe_car(o); verin_fe_car(o);
#elif defined(__wasm_simd128__)
  int64_t bb[32];
  const v128_t v38 = wasm_i64x2_splat(38);
  for (int j = 0; j < 16; j += 2) {
    v128_t vb = wasm_v128_load(b + j);
    wasm_v128_store(bb + 16 + j, vb);
    wasm_v128_store(bb + j, wasm_i64x2_mul(vb, v38));
  }
  v128_t t0 = wasm_i64x2_splat(0), t1 = t0, t2 = t0, t3 = t0, t4 = t0, t5 = t0, t6 = t0, t7 = t0;
  for (int i = 0; i < 16; i++) {
    v128_t va = wasm_i64x2_splat(a[i]);
    const int64_t* bp = bb + (16 - i);
    t0 = wasm_i64x2_add(t0, wasm_i64x2_mul(va, wasm_v128_load(bp + 0)));
    t1 = wasm_i64x2_add(t1, wasm_i64x2_mul(va, wasm_v128_load(bp + 2)));
    t2 = wasm_i64x2_add(t2, wasm_i64x2_mul(va, wasm_v128_load(bp + 4)));
    t3 = wasm_i64x2_add(t3, wasm_i64x2_mul(va, wasm_v128_load(bp + 6)));
    t4 = wasm_i64x2_add(t4, wasm_i64x2_mul(va, wasm_v128_load(bp + 8)));
    t5 = wasm_i64x2_add(t5, wasm_i64x2_mul(va, wasm_v128_load(bp + 10)));
    t6 = wasm_i64x2_add(t6, wasm_i64x2_mul(va, wasm_v128_load(bp + 12)));
    t7 = wasm_i64x2_add(t7, wasm_i64x2_mul(va, wasm_v128_load(bp + 14)));
  }
  wasm_v128_store(o + 0, t0); wasm_v128_store(o + 2, t1);
  wasm_v128_store(o + 4, t2); wasm_v128_store(o + 6, t3);
  wasm_v128_store(o + 8, t4); wasm_v128_store(o + 10, t5);
  wasm_v128_store(o + 12, t6); wasm_v128_store(o + 14, t7);
  verin_fe_car(o); verin_fe_car(o);
#else
  int64_t t[31] = {0};
  for (int i = 0; i < 16; i++) for (int j = 0; j < 16; j++) t[i + j] += a[i] * b[j];
  for (int i = 0; i < 15; i++) t[i] += 38 * t[i + 16];
  for (int i = 0; i < 16; i++) o[i] = t[i];
  verin_fe_car(o); verin_fe_car(o);
#endif
}
static void verin_fe_sq(verin_fe o, const verin_fe a) { verin_fe_mul(o, a, a); }
static void verin_fe_inv(verin_fe o, const verin_fe i) {
  verin_fe c; memcpy(c, i, sizeof(c));
  for (int a = 253; a >= 0; a--) { verin_fe_sq(c, c); if (a != 2 && a != 4) verin_fe_mul(c, c, i); }
  memcpy(o, c, sizeof(c));
}
static void verin_fe_pow2523(verin_fe o, const verin_fe i) {
  verin_fe c; memcpy(c, i, sizeof(c));
  for (int a = 250; a >= 0; a--) { verin_fe_sq(c, c); if (a != 1) verin_fe_mul(c, c, i); }
  memcpy(o, c, sizeof(c));
}

static void verin_x25519_scalarmult(uint8_t q[32], const uint8_t n[32], const uint8_t p[32]) {
  static const verin_fe _121665 = { 0xdb41, 1 };
  uint8_t z[32]; memcpy(z, n, 32);
  z[0] &= 248; z[31] = (z[31] & 127) | 64;
  verin_fe x, a = {1}, b = {0}, c = {0}, d = {1}, e, f;
  verin_fe_unpack(x, p); memcpy(b, x, sizeof(x));
  for (int i = 254; i >= 0; i--) {
    int r = (z[i >> 3] >> (i & 7)) & 1;
    verin_fe_sel(a, b, r); verin_fe_sel(c, d, r);
    verin_fe_add(e, a, c); verin_fe_sub(a, a, c); verin_fe_add(c, b, d); verin_fe_sub(b, b, d);
    verin_fe_sq(d, e); verin_fe_sq(f, a); verin_fe_mul(a, c, a); verin_fe_mul(c, b, e);
    verin_fe_add(e, a, c); verin_fe_sub(a, a, c); verin_fe_sq(b, a); verin_fe_sub(c, d, f);
    verin_fe_mul(a, c, _121665); verin_fe_add(a, a, d); verin_fe_mul(c, c, a); verin_fe_mul(a, d, f);
    verin_fe_mul(d, b, x); verin_fe_sq(b, e);
    verin_fe_sel(a, b, r); verin_fe_sel(c, d, r);
  }
  verin_fe_inv(c, c); verin_fe_mul(a, a, c); verin_fe_pack(q, a);
}

/* Ed25519 extended twisted Edwards coordinates */
static const verin_fe VERIN_ED_D  = {0x78a3,0x1359,0x4dca,0x75eb,0xd8ab,0x4141,0x0a4d,0x0070,0xe898,0x7779,0x4079,0x8cc7,0xfe73,0x2b6f,0x6cee,0x5203};
static const verin_fe VERIN_ED_D2 = {0xf159,0x26b2,0x9b94,0xebd6,0xb156,0x8283,0x149a,0x00e0,0xd130,0xeef3,0x80f2,0x198e,0xfce7,0x56df,0xd9dc,0x2406};
static const verin_fe VERIN_ED_X  = {0xd51a,0x8f25,0x2d60,0xc956,0xa7b2,0x9525,0xc760,0x692c,0xdc5c,0xfdd6,0xe231,0xc0a4,0x53fe,0xcd6e,0x36d3,0x2169};
static const verin_fe VERIN_ED_Y  = {0x6658,0x6666,0x6666,0x6666,0x6666,0x6666,0x6666,0x6666,0x6666,0x6666,0x6666,0x6666,0x6666,0x6666,0x6666,0x6666};
static const verin_fe VERIN_ED_I  = {0xa0b0,0x4a0e,0x1b27,0xc4ee,0xe478,0xad2f,0x1806,0x2f43,0xd7a7,0x3dfb,0x0099,0x2b4d,0xdf0b,0x4fc1,0x2480,0x2b83};
static const uint64_t VERIN_ED_L[32] = {
  0xed,0xd3,0xf5,0x5c,0x1a,0x63,0x12,0x58,0xd6,0x9c,0xf7,0xa2,0xde,0xf9,0xde,0x14,
  0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0x10
};

static void verin_ed_add(verin_fe p[4], verin_fe q[4]) {
  verin_fe a, b, c, d, t, e, f, g, h;
  verin_fe_sub(a, p[1], p[0]); verin_fe_sub(t, q[1], q[0]); verin_fe_mul(a, a, t);
  verin_fe_add(b, p[0], p[1]); verin_fe_add(t, q[0], q[1]); verin_fe_mul(b, b, t);
  verin_fe_mul(c, p[3], q[3]); verin_fe_mul(c, c, VERIN_ED_D2);
  verin_fe_mul(d, p[2], q[2]); verin_fe_add(d, d, d);
  verin_fe_sub(e, b, a); verin_fe_sub(f, d, c); verin_fe_add(g, d, c); verin_fe_add(h, b, a);
  verin_fe_mul(p[0], e, f); verin_fe_mul(p[1], h, g); verin_fe_mul(p[2], g, f); verin_fe_mul(p[3], e, h);
}
static void verin_ed_cswap(verin_fe p[4], verin_fe q[4], int b) {
  for (int i = 0; i < 4; i++) verin_fe_sel(p[i], q[i], b);
}
static void verin_ed_scalarmult(verin_fe p[4], verin_fe q[4], const uint8_t s[32]) {
  memset(p, 0, sizeof(verin_fe) * 4); p[1][0] = 1; p[2][0] = 1;
  for (int i = 255; i >= 0; i--) {
    int b = (s[i >> 3] >> (i & 7)) & 1;
    verin_ed_cswap(p, q, b); verin_ed_add(q, p); verin_ed_add(p, p); verin_ed_cswap(p, q, b);
  }
}
static void verin_ed_scalarbase(verin_fe p[4], const uint8_t s[32]) {
  verin_fe q[4]; memset(q, 0, sizeof(q));
  memcpy(q[0], VERIN_ED_X, sizeof(verin_fe)); memcpy(q[1], VERIN_ED_Y, sizeof(verin_fe));
  q[2][0] = 1; verin_fe_mul(q[3], VERIN_ED_X, VERIN_ED_Y);
  verin_ed_scalarmult(p, q, s);
}
static void verin_ed_pack(uint8_t r[32], verin_fe p[4]) {
  verin_fe tx, ty, zi;
  verin_fe_inv(zi, p[2]); verin_fe_mul(tx, p[0], zi); verin_fe_mul(ty, p[1], zi);
  verin_fe_pack(r, ty);
  uint8_t xb[32]; verin_fe_pack(xb, tx);
  r[31] ^= (uint8_t)((xb[0] & 1) << 7);
}
static int verin_ed_unpackneg(verin_fe r[4], const uint8_t p[32]) {
  verin_fe t, chk, num, den, den2, den4, den6;
  memset(r, 0, sizeof(verin_fe) * 4); r[2][0] = 1;
  verin_fe_unpack(r[1], p);
  verin_fe_sq(num, r[1]); verin_fe_mul(den, num, VERIN_ED_D);
  verin_fe one = {1}; verin_fe_sub(num, num, one); verin_fe_add(den, den, one);
  verin_fe_sq(den2, den); verin_fe_sq(den4, den2); verin_fe_mul(den6, den4, den2);
  verin_fe_mul(t, den6, num); verin_fe_mul(t, t, den);
  verin_fe_pow2523(t, t); verin_fe_mul(t, t, num); verin_fe_mul(t, t, den); verin_fe_mul(t, t, den);
  verin_fe_mul(r[0], t, den);
  verin_fe_sq(chk, r[0]); verin_fe_mul(chk, chk, den);
  uint8_t c1[32], c2[32]; verin_fe_pack(c1, chk); verin_fe_pack(c2, num);
  if (memcmp(c1, c2, 32) != 0) verin_fe_mul(r[0], r[0], VERIN_ED_I);
  verin_fe_sq(chk, r[0]); verin_fe_mul(chk, chk, den);
  verin_fe_pack(c1, chk);
  if (memcmp(c1, c2, 32) != 0) return -1;
  uint8_t xb[32]; verin_fe_pack(xb, r[0]);
  if ((xb[0] & 1) == (p[31] >> 7)) { verin_fe zero = {0}; verin_fe_sub(r[0], zero, r[0]); }
  verin_fe_mul(r[3], r[0], r[1]);
  return 0;
}
static void verin_ed_modL(uint8_t r[32], int64_t x[64]) {
  for (int i = 63; i >= 32; i--) {
    int64_t carry = 0;
    for (int j = i - 32; j < i - 12; j++) {
      x[j] += carry - 16 * x[i] * (int64_t)VERIN_ED_L[j - (i - 32)];
      carry = (x[j] + 128) >> 8; x[j] -= (int64_t)((uint64_t)carry << 8);
    }
    x[i - 12] += carry; x[i] = 0;
  }
  int64_t carry = 0;
  for (int j = 0; j < 32; j++) {
    x[j] += carry - (x[31] >> 4) * (int64_t)VERIN_ED_L[j];
    carry = x[j] >> 8; x[j] &= 255;
  }
  for (int j = 0; j < 32; j++) x[j] -= carry * (int64_t)VERIN_ED_L[j];
  for (int i = 0; i < 32; i++) { x[i + 1] += x[i] >> 8; r[i] = (uint8_t)(x[i] & 255); }
}
static void verin_ed_reduce(uint8_t r[64]) {
  int64_t x[64]; for (int i = 0; i < 64; i++) x[i] = r[i];
  memset(r, 0, 64); verin_ed_modL(r, x);
}
static void verin_ed25519_pubkey(const uint8_t sk[32], uint8_t pk[32]) {
  uint8_t d[64]; verin_sha512_raw(sk, 32, d);
  d[0] &= 248; d[31] = (d[31] & 63) | 64;
  verin_fe p[4]; verin_ed_scalarbase(p, d); verin_ed_pack(pk, p);
}
static void verin_ed25519_sign_raw(const uint8_t sk[32], const uint8_t* msg, size_t mlen, uint8_t sig[64]) {
  uint8_t d[64], pk[32], r[64], hram[64];
  verin_sha512_raw(sk, 32, d);
  d[0] &= 248; d[31] = (d[31] & 63) | 64;
  verin_fe p[4]; verin_ed_scalarbase(p, d); verin_ed_pack(pk, p);
  uint8_t* buf = (uint8_t*)malloc(64 + mlen);
  memcpy(buf, d + 32, 32); if (mlen > 0) memcpy(buf + 32, msg, mlen);
  verin_sha512_raw(buf, 32 + mlen, r); verin_ed_reduce(r);
  verin_ed_scalarbase(p, r); verin_ed_pack(sig, p);
  memcpy(buf, sig, 32); memcpy(buf + 32, pk, 32); if (mlen > 0) memcpy(buf + 64, msg, mlen);
  verin_sha512_raw(buf, 64 + mlen, hram); verin_ed_reduce(hram);
  free(buf);
  int64_t x[64] = {0};
  for (int i = 0; i < 32; i++) x[i] = r[i];
  for (int i = 0; i < 32; i++) for (int j = 0; j < 32; j++) x[i + j] += (int64_t)hram[i] * d[j];
  verin_ed_modL(sig + 32, x);
}
static int verin_ed25519_verify_raw(const uint8_t pk[32], const uint8_t* msg, size_t mlen, const uint8_t sig[64]) {
  verin_fe p[4], q[4];
  if (verin_ed_unpackneg(q, pk) != 0) return 0;
  uint8_t* buf = (uint8_t*)malloc(64 + mlen);
  memcpy(buf, sig, 32); memcpy(buf + 32, pk, 32); if (mlen > 0) memcpy(buf + 64, msg, mlen);
  uint8_t hram[64]; verin_sha512_raw(buf, 64 + mlen, hram); free(buf);
  verin_ed_reduce(hram);
  verin_ed_scalarmult(p, q, hram);
  verin_ed_scalarbase(q, sig + 32);
  verin_ed_add(p, q);
  uint8_t t[32]; verin_ed_pack(t, p);
  volatile uint8_t diff = 0;
  for (int i = 0; i < 32; i++) diff |= t[i] ^ sig[i];
  return diff == 0;
}

static void verin_random_bytes_os(VerinRtHeader* h, uint8_t* out, size_t len) {
  FILE* f = fopen("/dev/urandom", "rb");
  if (f) { size_t got = fread(out, 1, len, f); fclose(f); if (got == len) return; }
  VerinRtExtra* ex = verin_extra(h);
  for (size_t i = 0; i < len; i++) {
    uint64_t x = ex->rng_state; x ^= x << 13; x ^= x >> 7; x ^= x << 17; ex->rng_state = x;
    out[i] = (uint8_t)(x >> 56);
  }
}

/* ============================================================================
 * 3. `u8.is.*` Byte Predicates, `Cursor` ASCII/Varint/Bit Scanners, & Builder Varints
 * ============================================================================ */

#define VERIN_CLS_DIGIT 1u
#define VERIN_CLS_HEX   2u
#define VERIN_CLS_ALPHA 4u
#define VERIN_CLS_WS    8u

static uint8_t verin_ascii_cls(int32_t b) {
  if (b < 0 || b > 127) return 0;
  uint8_t c = 0;
  if (b >= '0' && b <= '9') c |= VERIN_CLS_DIGIT | VERIN_CLS_HEX;
  if ((b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')) c |= VERIN_CLS_ALPHA;
  if ((b >= 'a' && b <= 'f') || (b >= 'A' && b <= 'F')) c |= VERIN_CLS_HEX;
  if (b == ' ' || b == '\t' || b == '\n' || b == '\r') c |= VERIN_CLS_WS;
  return c;
}

int32_t verin_u8_is_digit(int32_t b) { return (verin_ascii_cls(b) & VERIN_CLS_DIGIT) != 0; }
int32_t verin_u8_is_hex(int32_t b)   { return (verin_ascii_cls(b) & VERIN_CLS_HEX) != 0; }
int32_t verin_u8_is_alpha(int32_t b) { return (verin_ascii_cls(b) & VERIN_CLS_ALPHA) != 0; }
int32_t verin_u8_is_alnum(int32_t b) { return (verin_ascii_cls(b) & (VERIN_CLS_ALPHA | VERIN_CLS_DIGIT)) != 0; }
int32_t verin_u8_is_ws(int32_t b)    { return (verin_ascii_cls(b) & VERIN_CLS_WS) != 0; }
int32_t verin_u8_is_ascii(int32_t b) { return b >= 0 && b <= 127; }

VerinVal verin_cursor_take_digits(VerinRtHeader* h, VerinVal cv) {
  if ((cv & VERIN_TAG_MASK) != VERIN_TAG_CURSOR) return verin_tag_ptr(VERIN_TAG_STR, (void*)&VERIN_EMPTY_STR);
  VerinCursor* c = (VerinCursor*)(uintptr_t)(cv & VERIN_PTR_MASK);
  uint32_t start = c->pos, pos = start, len = c->len;
  const uint8_t* p = c->base;
#if defined(__AVX2__)
  if (len - pos >= 32u) {
    const __m256i voff = _mm256_set1_epi8((char)('0' + 128));
    const __m256i vlim = _mm256_set1_epi8((char)(10 - 128));
    while (pos + 32u <= len) {
      __m256i v = _mm256_loadu_si256((const __m256i*)(p + pos));
      uint32_t m = (uint32_t)_mm256_movemask_epi8(_mm256_cmpgt_epi8(vlim, _mm256_sub_epi8(v, voff)));
      if (m != 0xffffffffu) { pos += (uint32_t)__builtin_ctz(~m); c->pos = pos; return verin_str_view_arena(h, (const char*)(p + start), pos - start); }
      pos += 32u;
    }
  }
#elif defined(__SSE2__)
  if (len - pos >= 16u) {
    const __m128i voff = _mm_set1_epi8((char)('0' + 128));
    const __m128i vlim = _mm_set1_epi8((char)(10 - 128));
    while (pos + 16u <= len) {
      __m128i v = _mm_loadu_si128((const __m128i*)(p + pos));
      uint32_t m = (uint32_t)_mm_movemask_epi8(_mm_cmpgt_epi8(vlim, _mm_sub_epi8(v, voff)));
      if (m != 0xffffu) { pos += (uint32_t)__builtin_ctz(~m); c->pos = pos; return verin_str_view_arena(h, (const char*)(p + start), pos - start); }
      pos += 16u;
    }
  }
#elif defined(__wasm_simd128__)
  if (len - pos >= 16u) {
    const v128_t vz = wasm_i8x16_splat('0');
    const v128_t v9 = wasm_i8x16_splat(9);
    while (pos + 16u <= len) {
      uint32_t m = (uint32_t)wasm_i8x16_bitmask(wasm_u8x16_le(wasm_i8x16_sub(wasm_v128_load(p + pos), vz), v9));
      if (m != 0xffffu) { pos += (uint32_t)__builtin_ctz(~m); c->pos = pos; return verin_str_view_arena(h, (const char*)(p + start), pos - start); }
      pos += 16u;
    }
  }
#endif
  while (pos < len && (uint8_t)(p[pos] - '0') <= 9u) pos++;
  c->pos = pos;
  return verin_str_view_arena(h, (const char*)(p + start), pos - start);
}

VerinVal verin_cursor_take_ident(VerinRtHeader* h, VerinVal cv) {
  if ((cv & VERIN_TAG_MASK) != VERIN_TAG_CURSOR) return verin_tag_ptr(VERIN_TAG_STR, (void*)&VERIN_EMPTY_STR);
  VerinCursor* c = (VerinCursor*)(uintptr_t)(cv & VERIN_PTR_MASK);
  uint32_t start = c->pos, pos = start, len = c->len;
  const uint8_t* p = c->base;
  if (pos < len && (verin_u8_is_alpha(p[pos]) || p[pos] == '_')) {
    pos++;
#if defined(__AVX2__)
    if (len - pos >= 32u) {
      const __m256i v20 = _mm256_set1_epi8(0x20);
      const __m256i va_off = _mm256_set1_epi8((char)('a' + 128));
      const __m256i va_lim = _mm256_set1_epi8((char)(26 - 128));
      const __m256i v0_off = _mm256_set1_epi8((char)('0' + 128));
      const __m256i v0_lim = _mm256_set1_epi8((char)(10 - 128));
      const __m256i vus = _mm256_set1_epi8('_');
      while (pos + 32u <= len) {
        __m256i v = _mm256_loadu_si256((const __m256i*)(p + pos));
        __m256i is_a = _mm256_cmpgt_epi8(va_lim, _mm256_sub_epi8(_mm256_or_si256(v, v20), va_off));
        __m256i is_d = _mm256_cmpgt_epi8(v0_lim, _mm256_sub_epi8(v, v0_off));
        __m256i is_u = _mm256_cmpeq_epi8(v, vus);
        uint32_t m = (uint32_t)_mm256_movemask_epi8(_mm256_or_si256(_mm256_or_si256(is_a, is_d), is_u));
        if (m != 0xffffffffu) { pos += (uint32_t)__builtin_ctz(~m); c->pos = pos; return verin_str_view_arena(h, (const char*)(p + start), pos - start); }
        pos += 32u;
      }
    }
#endif
#if defined(__SSE2__)
    if (len - pos >= 16u) {
      const __m128i v20 = _mm_set1_epi8(0x20);
      const __m128i va_off = _mm_set1_epi8((char)('a' + 128));
      const __m128i va_lim = _mm_set1_epi8((char)(26 - 128));
      const __m128i v0_off = _mm_set1_epi8((char)('0' + 128));
      const __m128i v0_lim = _mm_set1_epi8((char)(10 - 128));
      const __m128i vus = _mm_set1_epi8('_');
      while (pos + 16u <= len) {
        __m128i v = _mm_loadu_si128((const __m128i*)(p + pos));
        __m128i is_a = _mm_cmpgt_epi8(va_lim, _mm_sub_epi8(_mm_or_si128(v, v20), va_off));
        __m128i is_d = _mm_cmpgt_epi8(v0_lim, _mm_sub_epi8(v, v0_off));
        __m128i is_u = _mm_cmpeq_epi8(v, vus);
        uint32_t m = (uint32_t)_mm_movemask_epi8(_mm_or_si128(_mm_or_si128(is_a, is_d), is_u));
        if (m != 0xffffu) { pos += (uint32_t)__builtin_ctz(~m); c->pos = pos; return verin_str_view_arena(h, (const char*)(p + start), pos - start); }
        pos += 16u;
      }
    }
#elif defined(__wasm_simd128__)
    if (len - pos >= 16u) {
      const v128_t v20 = wasm_i8x16_splat(0x20);
      const v128_t va = wasm_i8x16_splat('a'), v25 = wasm_i8x16_splat(25);
      const v128_t v0 = wasm_i8x16_splat('0'), v9 = wasm_i8x16_splat(9);
      const v128_t vus = wasm_i8x16_splat('_');
      while (pos + 16u <= len) {
        v128_t v = wasm_v128_load(p + pos);
        v128_t ok = wasm_v128_or(
          wasm_v128_or(wasm_u8x16_le(wasm_i8x16_sub(wasm_v128_or(v, v20), va), v25),
                       wasm_u8x16_le(wasm_i8x16_sub(v, v0), v9)),
          wasm_i8x16_eq(v, vus));
        uint32_t m = (uint32_t)wasm_i8x16_bitmask(ok);
        if (m != 0xffffu) { pos += (uint32_t)__builtin_ctz(~m); c->pos = pos; return verin_str_view_arena(h, (const char*)(p + start), pos - start); }
        pos += 16u;
      }
    }
#endif
    while (pos < len && (verin_u8_is_alnum(p[pos]) || p[pos] == '_')) pos++;
  }
  c->pos = pos;
  return verin_str_view_arena(h, (const char*)(p + start), pos - start);
}

VerinVal verin_cursor_take_until_any(VerinRtHeader* h, VerinVal cv, VerinVal setv) {
  if ((cv & VERIN_TAG_MASK) != VERIN_TAG_CURSOR) return verin_tag_ptr(VERIN_TAG_STR, (void*)&VERIN_EMPTY_STR);
  VerinCursor* c = (VerinCursor*)(uintptr_t)(cv & VERIN_PTR_MASK);
  const uint8_t* s = NULL; uint32_t m = 0;
  verin_val_as_bytes(h, setv, &s, &m);
  uint32_t start = c->pos, pos = start, len = c->len;
  const uint8_t* p = c->base;
  if (m == 0) { c->pos = len; return verin_str_view_arena(h, (const char*)(p + start), len - start); }
  if (m <= 4u) {
    uint8_t s0 = s[0], s1 = m > 1u ? s[1] : s0, s2 = m > 2u ? s[2] : s0, s3 = m > 3u ? s[3] : s0;
#if defined(__AVX2__)
    if (len - pos >= 32u) {
      __m256i v0 = _mm256_set1_epi8((char)s0), v1 = _mm256_set1_epi8((char)s1);
      __m256i v2 = _mm256_set1_epi8((char)s2), v3 = _mm256_set1_epi8((char)s3);
      while (pos + 32u <= len) {
        __m256i v = _mm256_loadu_si256((const __m256i*)(p + pos));
        __m256i eq = _mm256_or_si256(
          _mm256_or_si256(_mm256_cmpeq_epi8(v, v0), _mm256_cmpeq_epi8(v, v1)),
          _mm256_or_si256(_mm256_cmpeq_epi8(v, v2), _mm256_cmpeq_epi8(v, v3)));
        uint32_t mask = (uint32_t)_mm256_movemask_epi8(eq);
        if (mask) { pos += (uint32_t)__builtin_ctz(mask); c->pos = pos; return verin_str_view_arena(h, (const char*)(p + start), pos - start); }
        pos += 32u;
      }
    }
#endif
#if defined(__SSE2__)
    if (len - pos >= 16u) {
      __m128i v0 = _mm_set1_epi8((char)s0), v1 = _mm_set1_epi8((char)s1);
      __m128i v2 = _mm_set1_epi8((char)s2), v3 = _mm_set1_epi8((char)s3);
      while (pos + 16u <= len) {
        __m128i v = _mm_loadu_si128((const __m128i*)(p + pos));
        __m128i eq = _mm_or_si128(
          _mm_or_si128(_mm_cmpeq_epi8(v, v0), _mm_cmpeq_epi8(v, v1)),
          _mm_or_si128(_mm_cmpeq_epi8(v, v2), _mm_cmpeq_epi8(v, v3)));
        uint32_t mask = (uint32_t)_mm_movemask_epi8(eq);
        if (mask) { pos += (uint32_t)__builtin_ctz(mask); c->pos = pos; return verin_str_view_arena(h, (const char*)(p + start), pos - start); }
        pos += 16u;
      }
    }
#elif defined(__wasm_simd128__)
    if (len - pos >= 16u) {
      v128_t v0 = wasm_i8x16_splat((int8_t)s0), v1 = wasm_i8x16_splat((int8_t)s1);
      v128_t v2 = wasm_i8x16_splat((int8_t)s2), v3 = wasm_i8x16_splat((int8_t)s3);
      while (pos + 16u <= len) {
        v128_t v = wasm_v128_load(p + pos);
        v128_t eq = wasm_v128_or(
          wasm_v128_or(wasm_i8x16_eq(v, v0), wasm_i8x16_eq(v, v1)),
          wasm_v128_or(wasm_i8x16_eq(v, v2), wasm_i8x16_eq(v, v3)));
        uint32_t mask = (uint32_t)wasm_i8x16_bitmask(eq);
        if (mask) { pos += (uint32_t)__builtin_ctz(mask); c->pos = pos; return verin_str_view_arena(h, (const char*)(p + start), pos - start); }
        pos += 16u;
      }
    }
#endif
    while (pos < len) {
      uint8_t b = p[pos];
      if (b == s0 || b == s1 || b == s2 || b == s3) break;
      pos++;
    }
    c->pos = pos;
    return verin_str_view_arena(h, (const char*)(p + start), pos - start);
  }
  if (m <= 8u) {
    pos = verin_scan_nibble8_first(p, pos, len, s, m, 1);
  } else {
    uint8_t bm[32]; memset(bm, 0, sizeof(bm));
    for (uint32_t i = 0; i < m; i++) bm[s[i] >> 3] |= (uint8_t)(1u << (s[i] & 7u));
    pos = verin_scan_bitmap256_first(p, pos, len, bm, 1);
  }
  c->pos = pos;
  return verin_str_view_arena(h, (const char*)(p + start), pos - start);
}

int32_t verin_cursor_skip_while_in(VerinRtHeader* h, VerinVal cv, VerinVal setv) {
  if ((cv & VERIN_TAG_MASK) != VERIN_TAG_CURSOR) return 0;
  VerinCursor* c = (VerinCursor*)(uintptr_t)(cv & VERIN_PTR_MASK);
  const uint8_t* s = NULL; uint32_t m = 0;
  verin_val_as_bytes(h, setv, &s, &m);
  if (m == 0) return 0;
  uint32_t start = c->pos, pos = start, len = c->len;
  const uint8_t* p = c->base;
  if (m <= 4u) {
    uint8_t s0 = s[0], s1 = m > 1u ? s[1] : s0, s2 = m > 2u ? s[2] : s0, s3 = m > 3u ? s[3] : s0;
#if defined(__AVX2__)
    if (len - pos >= 32u) {
      __m256i v0 = _mm256_set1_epi8((char)s0), v1 = _mm256_set1_epi8((char)s1);
      __m256i v2 = _mm256_set1_epi8((char)s2), v3 = _mm256_set1_epi8((char)s3);
      while (pos + 32u <= len) {
        __m256i v = _mm256_loadu_si256((const __m256i*)(p + pos));
        __m256i eq = _mm256_or_si256(
          _mm256_or_si256(_mm256_cmpeq_epi8(v, v0), _mm256_cmpeq_epi8(v, v1)),
          _mm256_or_si256(_mm256_cmpeq_epi8(v, v2), _mm256_cmpeq_epi8(v, v3)));
        uint32_t mask = (uint32_t)_mm256_movemask_epi8(eq);
        if (mask != 0xffffffffu) { pos += (uint32_t)__builtin_ctz(~mask); c->pos = pos; return (int32_t)(pos - start); }
        pos += 32u;
      }
    }
#endif
#if defined(__SSE2__)
    if (len - pos >= 16u) {
      __m128i v0 = _mm_set1_epi8((char)s0), v1 = _mm_set1_epi8((char)s1);
      __m128i v2 = _mm_set1_epi8((char)s2), v3 = _mm_set1_epi8((char)s3);
      while (pos + 16u <= len) {
        __m128i v = _mm_loadu_si128((const __m128i*)(p + pos));
        __m128i eq = _mm_or_si128(
          _mm_or_si128(_mm_cmpeq_epi8(v, v0), _mm_cmpeq_epi8(v, v1)),
          _mm_or_si128(_mm_cmpeq_epi8(v, v2), _mm_cmpeq_epi8(v, v3)));
        uint32_t mask = (uint32_t)_mm_movemask_epi8(eq);
        if (mask != 0xffffu) { pos += (uint32_t)__builtin_ctz(~mask); c->pos = pos; return (int32_t)(pos - start); }
        pos += 16u;
      }
    }
#elif defined(__wasm_simd128__)
    if (len - pos >= 16u) {
      v128_t v0 = wasm_i8x16_splat((int8_t)s0), v1 = wasm_i8x16_splat((int8_t)s1);
      v128_t v2 = wasm_i8x16_splat((int8_t)s2), v3 = wasm_i8x16_splat((int8_t)s3);
      while (pos + 16u <= len) {
        v128_t v = wasm_v128_load(p + pos);
        v128_t eq = wasm_v128_or(
          wasm_v128_or(wasm_i8x16_eq(v, v0), wasm_i8x16_eq(v, v1)),
          wasm_v128_or(wasm_i8x16_eq(v, v2), wasm_i8x16_eq(v, v3)));
        uint32_t mask = (uint32_t)wasm_i8x16_bitmask(eq);
        if (mask != 0xffffu) { pos += (uint32_t)__builtin_ctz(~mask); c->pos = pos; return (int32_t)(pos - start); }
        pos += 16u;
      }
    }
#endif
    while (pos < len) {
      uint8_t b = p[pos];
      if (b != s0 && b != s1 && b != s2 && b != s3) break;
      pos++;
    }
    c->pos = pos;
    return (int32_t)(pos - start);
  }
  if (m <= 8u) {
    pos = verin_scan_nibble8_first(p, pos, len, s, m, 0);
  } else {
    uint8_t bm[32]; memset(bm, 0, sizeof(bm));
    for (uint32_t i = 0; i < m; i++) bm[s[i] >> 3] |= (uint8_t)(1u << (s[i] & 7u));
    pos = verin_scan_bitmap256_first(p, pos, len, bm, 0);
  }
  c->pos = pos;
  return (int32_t)(pos - start);
}

VerinVal verin_cursor_read_u64_dec(VerinVal cv) {
  if ((cv & VERIN_TAG_MASK) != VERIN_TAG_CURSOR) return VERIN_NULL;
  VerinCursor* c = (VerinCursor*)(uintptr_t)(cv & VERIN_PTR_MASK);
  if (c->pos >= c->len || c->base[c->pos] < '0' || c->base[c->pos] > '9') return VERIN_NULL;
  uint64_t acc = 0;
  while (c->pos < c->len && c->base[c->pos] >= '0' && c->base[c->pos] <= '9') {
    acc = acc * 10ULL + (uint64_t)(c->base[c->pos++] - '0');
  }
  return verin_box_f64((double)acc);
}

VerinVal verin_cursor_read_u64_hex(VerinVal cv) {
  if ((cv & VERIN_TAG_MASK) != VERIN_TAG_CURSOR) return VERIN_NULL;
  VerinCursor* c = (VerinCursor*)(uintptr_t)(cv & VERIN_PTR_MASK);
  if (c->pos >= c->len || verin_hex_nib(c->base[c->pos]) < 0) return VERIN_NULL;
  uint64_t acc = 0;
  while (c->pos < c->len) {
    int d = verin_hex_nib(c->base[c->pos]);
    if (d < 0) break;
    acc = (acc << 4) | (uint64_t)d;
    c->pos++;
  }
  return verin_box_f64((double)acc);
}

VerinVal verin_cursor_read_uleb128(VerinVal cv) {
  if ((cv & VERIN_TAG_MASK) != VERIN_TAG_CURSOR) return VERIN_NULL;
  VerinCursor* c = (VerinCursor*)(uintptr_t)(cv & VERIN_PTR_MASK);
  uint32_t saved = c->pos;
  uint64_t acc = 0; int shift = 0;
  while (c->pos < c->len && shift < 64) {
    uint8_t b = c->base[c->pos++];
    acc |= (uint64_t)(b & 0x7fu) << shift;
    if ((b & 0x80u) == 0) return verin_box_f64((double)acc);
    shift += 7;
  }
  c->pos = saved;
  return VERIN_NULL;
}

VerinVal verin_cursor_read_zigzag(VerinVal cv) {
  VerinVal u = verin_cursor_read_uleb128(cv);
  if (u == VERIN_NULL) return VERIN_NULL;
  uint64_t n = (uint64_t)verin_unbox_f64(u);
  int64_t s = (int64_t)((n >> 1) ^ (0ULL - (n & 1ULL)));
  return verin_box_f64((double)s);
}

VerinVal verin_cursor_read_bits(VerinVal cv, int32_t nbits) {
  if ((cv & VERIN_TAG_MASK) != VERIN_TAG_CURSOR || nbits <= 0 || nbits > 53) return VERIN_NULL;
  VerinCursor* c = (VerinCursor*)(uintptr_t)(cv & VERIN_PTR_MASK);
  /* Sub-byte bit offset lives in upper 3 bits of flags (0..7) */
  uint32_t bit_off = (c->flags >> 8) & 7u;
  uint64_t avail_bits = ((uint64_t)(c->len - c->pos) << 3) - bit_off;
  if ((uint64_t)nbits > avail_bits) return VERIN_NULL;
  uint64_t acc = 0;
  for (int32_t i = 0; i < nbits; i++) {
    uint8_t bit = (c->base[c->pos] >> (7 - bit_off)) & 1u;
    acc = (acc << 1) | bit;
    bit_off++;
    if (bit_off == 8) { bit_off = 0; c->pos++; }
  }
  c->flags = (c->flags & ~0x700u) | (bit_off << 8);
  return verin_box_f64((double)acc);
}

VerinVal verin_tbuf_push_uleb128(VerinRtHeader* h, VerinVal tv, double val) {
  uint64_t v = val < 0.0 ? 0ULL : (uint64_t)val;
  do {
    uint8_t b = (uint8_t)(v & 0x7fu);
    v >>= 7;
    if (v != 0) b |= 0x80u;
    tv = verin_tbuf_push_byte(h, tv, b);
  } while (v != 0);
  return tv;
}

VerinVal verin_tbuf_push_zigzag(VerinRtHeader* h, VerinVal tv, double val) {
  int64_t n = (int64_t)val;
  uint64_t zz = (uint64_t)((n << 1) ^ (n >> 63));
  return verin_tbuf_push_uleb128(h, tv, (double)zz);
}

/* ============================================================================
 * 4. Native `VerinMap` / `VerinLruMap`, `VerinBitSet`, & Typed-Array `bsearch` / `heap`
 * ============================================================================ */

typedef struct VerinLruNode {
  VerinStr* key;
  VerinVal val;
  uint32_t hash;
  int32_t prev;
  int32_t next;
  int32_t bucket_idx;
  uint8_t used;
} VerinLruNode;

#define VERIN_MAP_CTRL_EMPTY   0x80u
#define VERIN_MAP_CTRL_DELETED 0xfeu

typedef struct VerinMap {
  VerinRec base; /* base.flags |= VERIN_REC_MAP (and VERIN_REC_LRU if lru_cap > 0) */
  uint32_t lru_cap;
  int32_t head;      /* oldest (LRU) */
  int32_t tail;      /* newest (MRU) */
  int32_t free_head; /* intrusive freelist via node.next */
  uint32_t node_cap;
  uint32_t node_len;
  VerinLruNode* nodes;
  int32_t* buckets;  /* node index (valid when ctrl[i] < 0x80); followed immediately by ctrl[bucket_cap + 16] */
  uint8_t* ctrl;     /* Bet 159: 16-way SwissTable metadata (0x80=empty, 0xFE=deleted, 0..127=h2) */
  uint32_t bucket_cap;
  uint32_t bucket_used;
} VerinMap;

static inline uint8_t verin_map_h2(uint32_t hash) {
  return (uint8_t)((hash >> 25) & 0x7fu);
}

static inline void verin_map_set_ctrl(uint8_t* ctrl, uint32_t bcap, uint32_t idx, uint8_t tag) {
  ctrl[idx] = tag;
  if (idx < 16u) ctrl[bcap + idx] = tag;
}

static inline uint32_t verin_map_find_free_slot(const uint8_t* ctrl, uint32_t bcap, uint32_t hash) {
  uint32_t mask = bcap - 1u;
  uint32_t pos = hash & mask;
  for (;;) {
#if defined(__SSE2__)
    uint32_t fm = (uint32_t)_mm_movemask_epi8(_mm_loadu_si128((const __m128i*)(ctrl + pos)));
    if (fm) return (pos + (uint32_t)__builtin_ctz(fm)) & mask;
#elif defined(__wasm_simd128__)
    uint32_t fm = (uint32_t)wasm_i8x16_bitmask(wasm_v128_load(ctrl + pos));
    if (fm) return (pos + (uint32_t)__builtin_ctz(fm)) & mask;
#else
    for (uint32_t k = 0; k < 16u; k++) {
      if (ctrl[pos + k] & 0x80u) return (pos + k) & mask;
    }
#endif
    pos = (pos + 16u) & mask;
  }
}

static uint32_t verin_next_pow2(uint32_t v) {
  uint32_t p = 16;
  while (p < v) p <<= 1;
  return p;
}

static VerinStr* verin_str_dup_heap(VerinStr* s) {
  VerinStr* cp = (VerinStr*)malloc(sizeof(VerinStr) + s->len + 1);
  cp->rc = 1; cp->len = s->len; cp->flags = s->flags & ~(VERIN_STR_ARENA | VERIN_STR_STATIC | VERIN_STR_BUILDER);
  cp->hash = s->hash;
  char* p = (char*)(cp + 1);
  if (s->len > 0) memcpy(p, s->ptr, s->len);
  p[s->len] = '\0';
  cp->ptr = p;
  return cp;
}

static VerinVal verin_map_val_persist(VerinRtHeader* h, VerinVal v) {
  return verin_promote(h, v);
}

void verin_map_free_fwd(VerinRec* r) {
  VerinMap* m = (VerinMap*)r;
  for (uint32_t i = 0; i < m->node_len; i++) {
    if (m->nodes[i].used) {
      if (m->nodes[i].key) verin_release(verin_tag_ptr(VERIN_TAG_STR, m->nodes[i].key));
      verin_release(m->nodes[i].val);
    }
  }
  free(m->nodes);
  free(m->buckets);
  free(m);
}

static void verin_map_rehash(VerinMap* m, uint32_t new_bcap) {
  size_t tbl_bytes = sizeof(int32_t) * (size_t)new_bcap + (size_t)new_bcap + 16u;
  int32_t* nb = (int32_t*)malloc(tbl_bytes);
  uint8_t* nc = (uint8_t*)(nb + new_bcap);
  memset(nc, VERIN_MAP_CTRL_EMPTY, (size_t)new_bcap + 16u);
  uint32_t used = 0;
  for (uint32_t i = 0; i < m->node_len; i++) {
    if (!m->nodes[i].used) continue;
    uint32_t h = m->nodes[i].hash;
    uint32_t idx = verin_map_find_free_slot(nc, new_bcap, h);
    verin_map_set_ctrl(nc, new_bcap, idx, verin_map_h2(h));
    nb[idx] = (int32_t)i;
    m->nodes[i].bucket_idx = (int32_t)idx;
    used++;
  }
  free(m->buckets);
  m->buckets = nb;
  m->ctrl = nc;
  m->bucket_cap = new_bcap;
  m->bucket_used = used;
}

static void verin_map_unlink(VerinMap* m, int32_t ni) {
  VerinLruNode* nd = &m->nodes[ni];
  if (nd->prev >= 0) m->nodes[nd->prev].next = nd->next; else m->head = nd->next;
  if (nd->next >= 0) m->nodes[nd->next].prev = nd->prev; else m->tail = nd->prev;
  nd->prev = nd->next = -1;
}

static void verin_map_link_tail(VerinMap* m, int32_t ni) {
  VerinLruNode* nd = &m->nodes[ni];
  nd->prev = m->tail; nd->next = -1;
  if (m->tail >= 0) m->nodes[m->tail].next = ni; else m->head = ni;
  m->tail = ni;
}

static int32_t verin_map_find_bucket(const VerinMap* m, const char* k, uint32_t klen, uint32_t hash) {
  uint32_t mask = m->bucket_cap - 1u;
  uint32_t pos = hash & mask;
  uint8_t h2 = verin_map_h2(hash);
  const uint8_t* ctrl = m->ctrl;
  const int32_t* buckets = m->buckets;
  const VerinLruNode* nodes = m->nodes;
#if defined(__SSE2__)
  const __m128i vh2 = _mm_set1_epi8((char)h2);
  const __m128i vempty = _mm_set1_epi8((char)VERIN_MAP_CTRL_EMPTY);
  for (;;) {
    __m128i g = _mm_loadu_si128((const __m128i*)(ctrl + pos));
    uint32_t match = (uint32_t)_mm_movemask_epi8(_mm_cmpeq_epi8(g, vh2));
    while (match) {
      uint32_t tz = (uint32_t)__builtin_ctz(match);
      uint32_t bi = (pos + tz) & mask;
      const VerinLruNode* nd = &nodes[buckets[bi]];
      if (__builtin_expect(nd->hash == hash && nd->key->len == klen && (klen == 0 || memcmp(nd->key->ptr, k, klen) == 0), 1)) {
        return (int32_t)bi;
      }
      match &= match - 1u;
    }
    if (__builtin_expect(_mm_movemask_epi8(_mm_cmpeq_epi8(g, vempty)) != 0, 1)) return -1;
    pos = (pos + 16u) & mask;
  }
#elif defined(__wasm_simd128__)
  const v128_t vh2 = wasm_i8x16_splat((int8_t)h2);
  const v128_t vempty = wasm_i8x16_splat((int8_t)VERIN_MAP_CTRL_EMPTY);
  for (;;) {
    v128_t g = wasm_v128_load(ctrl + pos);
    uint32_t match = (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(g, vh2));
    while (match) {
      uint32_t tz = (uint32_t)__builtin_ctz(match);
      uint32_t bi = (pos + tz) & mask;
      const VerinLruNode* nd = &nodes[buckets[bi]];
      if (__builtin_expect(nd->hash == hash && nd->key->len == klen && (klen == 0 || memcmp(nd->key->ptr, k, klen) == 0), 1)) {
        return (int32_t)bi;
      }
      match &= match - 1u;
    }
    if (__builtin_expect(wasm_i8x16_bitmask(wasm_i8x16_eq(g, vempty)) != 0, 1)) return -1;
    pos = (pos + 16u) & mask;
  }
#else
  for (;;) {
    int saw_empty = 0;
    for (uint32_t j = 0; j < 16u; j++) {
      uint8_t c = ctrl[pos + j];
      if (c == h2) {
        uint32_t bi = (pos + j) & mask;
        const VerinLruNode* nd = &nodes[buckets[bi]];
        if (nd->hash == hash && nd->key->len == klen && (klen == 0 || memcmp(nd->key->ptr, k, klen) == 0)) {
          return (int32_t)bi;
        }
      } else if (c == VERIN_MAP_CTRL_EMPTY) {
        saw_empty = 1;
      }
    }
    if (saw_empty) return -1;
    pos = (pos + 16u) & mask;
  }
#endif
}

VerinVal verin_map_new(VerinRtHeader* h, int32_t cap, int32_t lru_cap) {
  VerinMap* m = (VerinMap*)calloc(1, sizeof(VerinMap));
  m->base.rc = 1;
  m->base.flags = VERIN_REC_MAP | (lru_cap > 0 ? VERIN_REC_LRU : 0u);
  m->lru_cap = lru_cap > 0 ? (uint32_t)lru_cap : 0u;
  m->head = m->tail = m->free_head = -1;
  uint32_t lru_init = lru_cap > 0 ? ((uint32_t)lru_cap > 64u ? 64u : (uint32_t)lru_cap) : 16u;
  uint32_t init = cap > 0 ? (uint32_t)cap : lru_init;
  m->node_cap = init < 8 ? 8 : init;
  m->nodes = (VerinLruNode*)calloc(m->node_cap, sizeof(VerinLruNode));
  m->bucket_cap = verin_next_pow2(m->node_cap * 2);
  size_t tbl_bytes = sizeof(int32_t) * (size_t)m->bucket_cap + (size_t)m->bucket_cap + 16u;
  m->buckets = (int32_t*)malloc(tbl_bytes);
  m->ctrl = (uint8_t*)(m->buckets + m->bucket_cap);
  memset(m->ctrl, VERIN_MAP_CTRL_EMPTY, (size_t)m->bucket_cap + 16u);
  VerinVal mv = verin_tag_ptr(VERIN_TAG_REC, m);
  if (h) verin_defer_push(h, mv);
  return mv;
}

static VerinMap* verin_map_clone(const VerinMap* src) {
  VerinMap* cp = (VerinMap*)calloc(1, sizeof(VerinMap));
  *cp = *src;
  cp->base.rc = 1;
  cp->nodes = (VerinLruNode*)malloc(sizeof(VerinLruNode) * src->node_cap);
  memcpy(cp->nodes, src->nodes, sizeof(VerinLruNode) * src->node_cap);
  for (uint32_t i = 0; i < cp->node_len; i++) {
    if (cp->nodes[i].used) {
      if (cp->nodes[i].key) cp->nodes[i].key = verin_str_dup_heap(cp->nodes[i].key);
      cp->nodes[i].val = verin_promote(NULL, cp->nodes[i].val);
    }
  }
  size_t tbl_bytes = sizeof(int32_t) * (size_t)src->bucket_cap + (size_t)src->bucket_cap + 16u;
  cp->buckets = (int32_t*)malloc(tbl_bytes);
  memcpy(cp->buckets, src->buckets, tbl_bytes);
  cp->ctrl = (uint8_t*)(cp->buckets + src->bucket_cap);
  return cp;
}

void verin_map_cow_durable(VerinRtHeader* h, VerinVal* slot) {
  if (!slot || ((*slot) & VERIN_TAG_MASK) != VERIN_TAG_REC) return;
  VerinVal old = *slot;
  VerinRec* r = (VerinRec*)(uintptr_t)(old & VERIN_PTR_MASK);
  if (!(r->flags & VERIN_REC_MAP)) return;
  if (r->rc <= 1) return;
  VerinMap* cp = verin_map_clone((const VerinMap*)r);
  *slot = verin_tag_ptr(VERIN_TAG_REC, cp);
  verin_defer_push(h, old);
}

static VerinVal verin_map_get_raw(VerinRtHeader* h, VerinMap* m, VerinVal kv, int touch) {
  VerinStr* ks = verin_val_to_sstr(h, kv);
  int32_t bi = verin_map_find_bucket(m, ks->ptr, ks->len, verin_str_hash(ks));
  if (bi < 0) return VERIN_NULL;
  int32_t ni = m->buckets[bi];
  if (touch && m->lru_cap > 0 && ni != m->tail) {
    verin_map_unlink(m, ni);
    verin_map_link_tail(m, ni);
  }
  return m->nodes[ni].val;
}

static int32_t verin_map_del_raw(VerinRtHeader* h, VerinMap* m, VerinVal kv) {
  VerinStr* ks = verin_val_to_sstr(h, kv);
  int32_t bi = verin_map_find_bucket(m, ks->ptr, ks->len, verin_str_hash(ks));
  if (bi < 0) return 0;
  int32_t ni = m->buckets[bi];
  verin_map_set_ctrl(m->ctrl, m->bucket_cap, (uint32_t)bi, VERIN_MAP_CTRL_DELETED);
  verin_map_unlink(m, ni);
  if (m->nodes[ni].key) verin_defer_push(h, verin_tag_ptr(VERIN_TAG_STR, m->nodes[ni].key));
  verin_defer_push(h, m->nodes[ni].val);
  m->nodes[ni].key = NULL;
  m->nodes[ni].val = VERIN_NULL;
  m->nodes[ni].used = 0;
  m->nodes[ni].next = m->free_head;
  m->free_head = ni;
  m->base.len--;
  return 1;
}

static VerinVal verin_map_evict_raw(VerinRtHeader* h, VerinMap* m) {
  if (m->head < 0) return VERIN_NULL;
  int32_t ni = m->head;
  VerinLruNode nd = m->nodes[ni];
  if (nd.bucket_idx >= 0) verin_map_set_ctrl(m->ctrl, m->bucket_cap, (uint32_t)nd.bucket_idx, VERIN_MAP_CTRL_DELETED);
  verin_map_unlink(m, ni);
  if (nd.key) verin_defer_push(h, verin_tag_ptr(VERIN_TAG_STR, nd.key));
  verin_defer_push(h, nd.val);
  m->nodes[ni].key = NULL;
  m->nodes[ni].val = VERIN_NULL;
  m->nodes[ni].used = 0;
  m->nodes[ni].next = m->free_head;
  m->free_head = ni;
  m->base.len--;
  VerinVal r = verin_rec_new(h);
  verin_rec_set_lit(h, r, "key", 3, verin_tag_ptr(VERIN_TAG_STR, nd.key));
  verin_rec_set_lit(h, r, "value", 5, nd.val);
  return r;
}

static VerinVal verin_map_set_raw(VerinRtHeader* h, VerinMap* m, VerinVal kv, VerinVal val) {
  VerinStr* ks = verin_val_to_sstr(h, kv);
  uint32_t kh = verin_str_hash(ks);
  VerinVal pv = verin_map_val_persist(h, val);
  int32_t bi = verin_map_find_bucket(m, ks->ptr, ks->len, kh);
  if (bi >= 0) {
    int32_t ni = m->buckets[bi];
    VerinVal old_v = m->nodes[ni].val;
    m->nodes[ni].val = pv;
    verin_defer_push(h, old_v);
    if (m->lru_cap > 0 && ni != m->tail) {
      verin_map_unlink(m, ni);
      verin_map_link_tail(m, ni);
    }
    return verin_tag_ptr(VERIN_TAG_REC, m);
  }
  if (m->bucket_cap == 0 || (m->bucket_used + 1) * 10 >= m->bucket_cap * 7) {
    uint32_t next_bcap = m->bucket_cap == 0 ? 16u : (m->base.len * 2 >= m->bucket_cap ? m->bucket_cap * 2 : m->bucket_cap);
    verin_map_rehash(m, next_bcap);
  }
  int32_t ni;
  if (m->free_head >= 0) {
    ni = m->free_head;
    m->free_head = m->nodes[ni].next;
  } else {
    if (m->node_len >= m->node_cap) {
      m->node_cap = m->node_cap ? m->node_cap * 2 : 8u;
      m->nodes = (VerinLruNode*)realloc(m->nodes, sizeof(VerinLruNode) * m->node_cap);
    }
    ni = (int32_t)m->node_len++;
  }
  m->nodes[ni].key = verin_str_dup_heap(ks);
  m->nodes[ni].val = pv;
  m->nodes[ni].hash = kh;
  m->nodes[ni].used = 1;
  m->nodes[ni].prev = m->nodes[ni].next = -1;
  verin_map_link_tail(m, ni);
  uint32_t idx = verin_map_find_free_slot(m->ctrl, m->bucket_cap, kh);
  if (m->ctrl[idx] == VERIN_MAP_CTRL_EMPTY) m->bucket_used++;
  verin_map_set_ctrl(m->ctrl, m->bucket_cap, idx, verin_map_h2(kh));
  m->buckets[idx] = ni;
  m->nodes[ni].bucket_idx = (int32_t)idx;
  m->base.len++;
  if (m->lru_cap > 0 && m->base.len > m->lru_cap && m->head >= 0) {
    int32_t old = m->head;
    int32_t obi = m->nodes[old].bucket_idx;
    if (obi >= 0) verin_map_set_ctrl(m->ctrl, m->bucket_cap, (uint32_t)obi, VERIN_MAP_CTRL_DELETED);
    verin_map_unlink(m, old);
    if (m->nodes[old].key) verin_defer_push(h, verin_tag_ptr(VERIN_TAG_STR, m->nodes[old].key));
    verin_defer_push(h, m->nodes[old].val);
    m->nodes[old].key = NULL;
    m->nodes[old].val = VERIN_NULL;
    m->nodes[old].used = 0;
    m->nodes[old].next = m->free_head;
    m->free_head = old;
    m->base.len--;
  }
  return verin_tag_ptr(VERIN_TAG_REC, m);
}

static VerinVal verin_map_keys_raw(VerinRtHeader* h, const VerinMap* m) {
  uint32_t n = m->base.len;
  uint32_t cap = n > 8u ? n : 8u;
  size_t list_sz = (sizeof(VerinList) + 7u) & ~7u;
  uint8_t* mem = (uint8_t*)verin_arena_alloc(&h->arena, list_sz + sizeof(VerinVal) * (size_t)cap);
  VerinList* l = (VerinList*)mem;
  VerinVal* items = (VerinVal*)(mem + list_sz);
  l->rc = 1; l->len = n; l->cap = cap; l->flags = VERIN_STR_ARENA; l->items = items;
  uint32_t idx = 0u;
  for (int32_t ni = m->head; ni >= 0; ni = m->nodes[ni].next) {
    items[idx++] = verin_tag_ptr(VERIN_TAG_STR, m->nodes[ni].key);
  }
  l->len = idx;
  return verin_tag_ptr(VERIN_TAG_LIST, l);
}

static VerinVal verin_map_get_fwd(VerinRtHeader* h, VerinVal mv, VerinVal kv) {
  return verin_map_get_raw(h, (VerinMap*)(uintptr_t)(mv & VERIN_PTR_MASK), kv, 1);
}
static VerinVal verin_map_set_fwd(VerinRtHeader* h, VerinVal mv, VerinVal kv, VerinVal val) {
  return verin_map_set_raw(h, (VerinMap*)(uintptr_t)(mv & VERIN_PTR_MASK), kv, val);
}
static int32_t verin_map_del_fwd(VerinRtHeader* h, VerinVal mv, VerinVal kv) {
  return verin_map_del_raw(h, (VerinMap*)(uintptr_t)(mv & VERIN_PTR_MASK), kv);
}
static int32_t verin_map_has_fwd(VerinRtHeader* h, VerinVal mv, VerinVal kv) {
  VerinMap* m = (VerinMap*)(uintptr_t)(mv & VERIN_PTR_MASK);
  VerinStr* ks = verin_val_to_sstr(h, kv);
  return verin_map_find_bucket(m, ks->ptr, ks->len, verin_str_hash(ks)) >= 0 ? 1 : 0;
}
static VerinVal verin_map_keys_fwd(VerinRtHeader* h, VerinVal mv) {
  return verin_map_keys_raw(h, (const VerinMap*)(uintptr_t)(mv & VERIN_PTR_MASK));
}
VerinVal verin_map_peek(VerinRtHeader* h, VerinVal mv, VerinVal kv) {
  if ((mv & VERIN_TAG_MASK) == VERIN_TAG_REC) {
    VerinRec* r = (VerinRec*)(uintptr_t)(mv & VERIN_PTR_MASK);
    if (r->flags & VERIN_REC_MAP) return verin_map_get_raw(h, (VerinMap*)r, kv, 0);
  }
  return VERIN_NULL;
}
VerinVal verin_map_evict(VerinRtHeader* h, VerinVal mv) {
  if ((mv & VERIN_TAG_MASK) == VERIN_TAG_REC) {
    VerinRec* r = (VerinRec*)(uintptr_t)(mv & VERIN_PTR_MASK);
    if (r->flags & VERIN_REC_MAP) return verin_map_evict_raw(h, (VerinMap*)r);
  }
  return VERIN_NULL;
}

void verin_map_append_json_fwd(VerinStrBuf* sb, VerinVal v) {
  const VerinMap* m = (const VerinMap*)(uintptr_t)(v & VERIN_PTR_MASK);
  sb_append(sb, "{", 1);
  bool first = true;
  for (int32_t ni = m->head; ni >= 0; ni = m->nodes[ni].next) {
    if (!first) sb_append(sb, ",", 1);
    first = false;
    sb_append_json(sb, verin_tag_ptr(VERIN_TAG_STR, m->nodes[ni].key));
    sb_append(sb, ":", 1);
    sb_append_json(sb, m->nodes[ni].val);
  }
  sb_append(sb, "}", 1);
}

/* --- BitSet (packed uint64_t[] inside VerinTypedBuf with VERIN_TBUF_BITSET) --- */
VerinVal verin_bitset_new(VerinRtHeader* h, int32_t nbits) {
  if (nbits < 0) nbits = 0;
  uint32_t nwords = ((uint32_t)nbits + 63u) >> 6;
  VerinVal tv = verin_tbuf_new(h, VERIN_ELEM_U64, (int32_t)nwords, (int32_t)(nwords > 0 ? nwords : 1), 0, VERIN_NULL);
  VerinTypedBuf* tb = (VerinTypedBuf*)(uintptr_t)(tv & VERIN_PTR_MASK);
  tb->flags |= VERIN_TBUF_BITSET;
  tb->len = (uint32_t)nbits; /* bit length */
  return tv;
}

VerinVal verin_bitset_set(VerinVal bv, int32_t i) {
  if (__builtin_expect((bv & VERIN_TAG_MASK) != VERIN_TAG_TBUF, 0)) return bv;
  VerinTypedBuf* tb = (VerinTypedBuf*)(uintptr_t)(bv & VERIN_PTR_MASK);
  if (i >= 0 && (uint32_t)i < tb->len) ((uint64_t*)tb->data)[(uint32_t)i >> 6] |= 1ULL << (i & 63);
  return bv;
}
VerinVal verin_bitset_clear(VerinVal bv, int32_t i) {
  if (__builtin_expect((bv & VERIN_TAG_MASK) != VERIN_TAG_TBUF, 0)) return bv;
  VerinTypedBuf* tb = (VerinTypedBuf*)(uintptr_t)(bv & VERIN_PTR_MASK);
  if (i >= 0 && (uint32_t)i < tb->len) ((uint64_t*)tb->data)[(uint32_t)i >> 6] &= ~(1ULL << (i & 63));
  return bv;
}
int32_t verin_bitset_test(VerinVal bv, int32_t i) {
  if (__builtin_expect((bv & VERIN_TAG_MASK) != VERIN_TAG_TBUF, 0)) return 0;
  VerinTypedBuf* tb = (VerinTypedBuf*)(uintptr_t)(bv & VERIN_PTR_MASK);
  if (i < 0 || (uint32_t)i >= tb->len) return 0;
  return (int32_t)((((const uint64_t*)tb->data)[(uint32_t)i >> 6] >> (i & 63)) & 1ULL);
}
int32_t verin_bitset_count(VerinVal bv) {
  if (__builtin_expect((bv & VERIN_TAG_MASK) != VERIN_TAG_TBUF, 0)) return 0;
  VerinTypedBuf* tb = (VerinTypedBuf*)(uintptr_t)(bv & VERIN_PTR_MASK);
  uint32_t nw = (tb->len + 63u) >> 6;
  const uint64_t* w = (const uint64_t*)tb->data;
  int32_t total = 0;
  uint32_t i = 0;
#if defined(__AVX2__)
  if (nw >= 8u) {
    const __m256i lut = _mm256_setr_epi8(
      0,1,1,2,1,2,2,3,1,2,2,3,2,3,3,4,
      0,1,1,2,1,2,2,3,1,2,2,3,2,3,3,4);
    const __m256i lo_mask = _mm256_set1_epi8(0x0f);
    const __m256i zero = _mm256_setzero_si256();
    __m256i acc = zero;
    for (; i + 4u <= nw; ) {
      __m256i local = zero;
      uint32_t chunk_end = i + 120u;
      if (chunk_end > (nw & ~3u)) chunk_end = nw & ~3u;
      for (; i < chunk_end; i += 4u) {
        __m256i v = _mm256_loadu_si256((const __m256i*)(w + i));
        __m256i lo = _mm256_and_si256(v, lo_mask);
        __m256i hi = _mm256_and_si256(_mm256_srli_epi16(v, 4), lo_mask);
        local = _mm256_add_epi8(local, _mm256_add_epi8(_mm256_shuffle_epi8(lut, lo), _mm256_shuffle_epi8(lut, hi)));
      }
      acc = _mm256_add_epi64(acc, _mm256_sad_epu8(local, zero));
    }
    uint64_t lanes[4];
    _mm256_storeu_si256((__m256i*)lanes, acc);
    total += (int32_t)(lanes[0] + lanes[1] + lanes[2] + lanes[3]);
  }
#elif defined(__wasm_simd128__)
  if (nw >= 4u) {
    v128_t acc = wasm_i32x4_splat(0);
    for (; i + 2u <= nw; i += 2u) {
      v128_t c8 = wasm_i8x16_popcnt(wasm_v128_load(w + i));
      v128_t c16 = wasm_u16x8_extadd_pairwise_u8x16(c8);
      acc = wasm_i32x4_add(acc, wasm_u32x4_extadd_pairwise_u16x8(c16));
    }
    total += wasm_i32x4_extract_lane(acc, 0) + wasm_i32x4_extract_lane(acc, 1) +
             wasm_i32x4_extract_lane(acc, 2) + wasm_i32x4_extract_lane(acc, 3);
  }
#endif
  for (; i < nw; i++) total += __builtin_popcountll(w[i]);
  return total;
}
int32_t verin_bitset_first_one(VerinVal bv) {
  if (__builtin_expect((bv & VERIN_TAG_MASK) != VERIN_TAG_TBUF, 0)) return -1;
  VerinTypedBuf* tb = (VerinTypedBuf*)(uintptr_t)(bv & VERIN_PTR_MASK);
  uint32_t nw = (tb->len + 63u) >> 6;
  const uint64_t* w = (const uint64_t*)tb->data;
  uint32_t i = 0;
#if defined(__AVX2__)
  for (; i + 4u <= nw; i += 4u) {
    __m256i v = _mm256_loadu_si256((const __m256i*)(w + i));
    if (!_mm256_testz_si256(v, v)) break;
  }
#elif defined(__wasm_simd128__)
  for (; i + 2u <= nw; i += 2u) {
    if (wasm_v128_any_true(wasm_v128_load(w + i))) break;
  }
#endif
  for (; i < nw; i++) {
    if (w[i] != 0) {
      int32_t idx = (int32_t)(i << 6) + __builtin_ctzll(w[i]);
      return (uint32_t)idx < tb->len ? idx : -1;
    }
  }
  return -1;
}
int32_t verin_bitset_first_zero(VerinVal bv) {
  if (__builtin_expect((bv & VERIN_TAG_MASK) != VERIN_TAG_TBUF, 0)) return -1;
  VerinTypedBuf* tb = (VerinTypedBuf*)(uintptr_t)(bv & VERIN_PTR_MASK);
  uint32_t nw = (tb->len + 63u) >> 6;
  const uint64_t* w = (const uint64_t*)tb->data;
  uint32_t i = 0;
#if defined(__AVX2__)
  __m256i ones = _mm256_set1_epi8(-1);
  for (; i + 4u <= nw; i += 4u) {
    __m256i v = _mm256_loadu_si256((const __m256i*)(w + i));
    if (!_mm256_testc_si256(v, ones)) break;
  }
#elif defined(__wasm_simd128__)
  for (; i + 2u <= nw; i += 2u) {
    if (wasm_v128_any_true(wasm_v128_not(wasm_v128_load(w + i)))) break;
  }
#endif
  for (; i < nw; i++) {
    uint64_t inv = ~w[i];
    if (inv != 0) {
      int32_t idx = (int32_t)(i << 6) + __builtin_ctzll(inv);
      return (uint32_t)idx < tb->len ? idx : -1;
    }
  }
  return -1;
}
VerinVal verin_bitset_binop(VerinRtHeader* h, VerinVal av, VerinVal bv, int32_t is_or) {
  if (__builtin_expect((av & VERIN_TAG_MASK) != VERIN_TAG_TBUF || (bv & VERIN_TAG_MASK) != VERIN_TAG_TBUF, 0)) return VERIN_NULL;
  VerinTypedBuf* a = (VerinTypedBuf*)(uintptr_t)(av & VERIN_PTR_MASK);
  VerinTypedBuf* b = (VerinTypedBuf*)(uintptr_t)(bv & VERIN_PTR_MASK);
  uint32_t nbits = is_or ? (a->len > b->len ? a->len : b->len) : (a->len < b->len ? a->len : b->len);
  VerinVal outv = verin_bitset_new(h, (int32_t)nbits);
  VerinTypedBuf* o = (VerinTypedBuf*)(uintptr_t)(outv & VERIN_PTR_MASK);
  uint32_t nw = (nbits + 63u) >> 6;
  uint32_t na = (a->len + 63u) >> 6, nb = (b->len + 63u) >> 6;
  uint32_t nmin = na < nb ? na : nb;
  if (nmin > nw) nmin = nw;
  const uint64_t* wa = (const uint64_t*)a->data;
  const uint64_t* wb = (const uint64_t*)b->data;
  uint64_t* wo = (uint64_t*)o->data;
  uint32_t i = 0;
#if defined(__AVX2__)
  if (is_or) {
    for (; i + 4u <= nmin; i += 4u)
      _mm256_storeu_si256((__m256i*)(wo + i), _mm256_or_si256(_mm256_loadu_si256((const __m256i*)(wa + i)), _mm256_loadu_si256((const __m256i*)(wb + i))));
  } else {
    for (; i + 4u <= nmin; i += 4u)
      _mm256_storeu_si256((__m256i*)(wo + i), _mm256_and_si256(_mm256_loadu_si256((const __m256i*)(wa + i)), _mm256_loadu_si256((const __m256i*)(wb + i))));
  }
#elif defined(__SSE2__)
  if (is_or) {
    for (; i + 2u <= nmin; i += 2u)
      _mm_storeu_si128((__m128i*)(wo + i), _mm_or_si128(_mm_loadu_si128((const __m128i*)(wa + i)), _mm_loadu_si128((const __m128i*)(wb + i))));
  } else {
    for (; i + 2u <= nmin; i += 2u)
      _mm_storeu_si128((__m128i*)(wo + i), _mm_and_si128(_mm_loadu_si128((const __m128i*)(wa + i)), _mm_loadu_si128((const __m128i*)(wb + i))));
  }
#elif defined(__wasm_simd128__)
  if (is_or) {
    for (; i + 2u <= nmin; i += 2u)
      wasm_v128_store(wo + i, wasm_v128_or(wasm_v128_load(wa + i), wasm_v128_load(wb + i)));
  } else {
    for (; i + 2u <= nmin; i += 2u)
      wasm_v128_store(wo + i, wasm_v128_and(wasm_v128_load(wa + i), wasm_v128_load(wb + i)));
  }
#endif
  for (; i < nmin; i++) wo[i] = is_or ? (wa[i] | wb[i]) : (wa[i] & wb[i]);
  if (is_or && i < nw) {
    const uint64_t* src = (na > nb) ? wa : wb;
    memcpy(wo + i, src + i, (size_t)(nw - i) * sizeof(uint64_t));
  }
  return outv;
}
int32_t verin_val_count0(VerinVal v) {
  if ((v & VERIN_TAG_MASK) == VERIN_TAG_TBUF) {
    VerinTypedBuf* tb = (VerinTypedBuf*)(uintptr_t)(v & VERIN_PTR_MASK);
    if (tb->flags & VERIN_TBUF_BITSET) return verin_bitset_count(v);
  }
  return verin_val_len(v);
}

/* --- Typed-Array `bsearch`, `heap.push`, `heap.pop` (Bet 167: direct specialized i32/f64/u32 loops) --- */
static int32_t verin_tbuf_bsearch(VerinVal tv, double target) {
  if ((tv & VERIN_TAG_MASK) == VERIN_TAG_TBUF) {
    VerinTypedBuf* tb = (VerinTypedBuf*)(uintptr_t)(tv & VERIN_PTR_MASK);
    int32_t lo = 0, hi = (int32_t)tb->len - 1;
    if (tb->elem_kind == VERIN_ELEM_I32) {
      const int32_t* p = (const int32_t*)tb->data;
      while (lo <= hi) {
        int32_t mid = lo + ((hi - lo) >> 1);
        double v = (double)p[mid];
        if (v == target) return mid;
        if (v < target) lo = mid + 1; else hi = mid - 1;
      }
      return -(lo + 1);
    }
    if (tb->elem_kind == VERIN_ELEM_F64) {
      const double* p = (const double*)tb->data;
      while (lo <= hi) {
        int32_t mid = lo + ((hi - lo) >> 1);
        double v = p[mid];
        if (v == target) return mid;
        if (v < target) lo = mid + 1; else hi = mid - 1;
      }
      return -(lo + 1);
    }
    if (tb->elem_kind == VERIN_ELEM_U32) {
      const uint32_t* p = (const uint32_t*)tb->data;
      while (lo <= hi) {
        int32_t mid = lo + ((hi - lo) >> 1);
        double v = (double)p[mid];
        if (v == target) return mid;
        if (v < target) lo = mid + 1; else hi = mid - 1;
      }
      return -(lo + 1);
    }
    while (lo <= hi) {
      int32_t mid = lo + ((hi - lo) >> 1);
      double v = verin_tbuf_get_f64(tv, mid);
      if (v == target) return mid;
      if (v < target) lo = mid + 1; else hi = mid - 1;
    }
    return -(lo + 1);
  }
  if ((tv & VERIN_TAG_MASK) == VERIN_TAG_LIST) {
    VerinList* lst = (VerinList*)(uintptr_t)(tv & VERIN_PTR_MASK);
    int32_t lo = 0, hi = (int32_t)lst->len - 1;
    while (lo <= hi) {
      int32_t mid = lo + ((hi - lo) >> 1);
      double v = verin_unbox_f64(lst->items[mid]);
      if (v == target) return mid;
      if (v < target) lo = mid + 1; else hi = mid - 1;
    }
    return -(lo + 1);
  }
  return -1;
}

VerinVal verin_tbuf_heap_push(VerinRtHeader* h, VerinVal tv, VerinVal val) {
  if ((tv & VERIN_TAG_MASK) == VERIN_TAG_TBUF) {
    tv = verin_tbuf_push(h, tv, val);
    VerinTypedBuf* tb = (VerinTypedBuf*)(uintptr_t)(tv & VERIN_PTR_MASK);
    int32_t i = (int32_t)tb->len - 1;
    if (tb->elem_kind == VERIN_ELEM_I32) {
      int32_t* a = (int32_t*)tb->data;
      int32_t cur = a[i];
      while (i > 0) {
        int32_t p = (i - 1) >> 1;
        if (a[p] <= cur) break;
        a[i] = a[p];
        i = p;
      }
      a[i] = cur;
      return tv;
    }
    if (tb->elem_kind == VERIN_ELEM_F64) {
      double* a = (double*)tb->data;
      double cur = a[i];
      while (i > 0) {
        int32_t p = (i - 1) >> 1;
        if (a[p] <= cur) break;
        a[i] = a[p];
        i = p;
      }
      a[i] = cur;
      return tv;
    }
    while (i > 0) {
      int32_t p = (i - 1) >> 1;
      if (verin_tbuf_get_f64(tv, p) <= verin_tbuf_get_f64(tv, i)) break;
      verin_tbuf_swap(tv, p, i);
      i = p;
    }
    return tv;
  }
  if ((tv & VERIN_TAG_MASK) == VERIN_TAG_LIST) {
    tv = verin_list_append_local(h, tv, val);
    VerinList* lst = (VerinList*)(uintptr_t)(tv & VERIN_PTR_MASK);
    int32_t i = (int32_t)lst->len - 1;
    while (i > 0) {
      int32_t p = (i - 1) >> 1;
      if (verin_unbox_f64(lst->items[p]) <= verin_unbox_f64(lst->items[i])) break;
      VerinVal tmp = lst->items[p]; lst->items[p] = lst->items[i]; lst->items[i] = tmp;
      i = p;
    }
    return tv;
  }
  return tv;
}

VerinVal verin_tbuf_heap_pop(VerinRtHeader* h, VerinVal tv) {
  if ((tv & VERIN_TAG_MASK) == VERIN_TAG_TBUF) {
    VerinTypedBuf* tb = (VerinTypedBuf*)(uintptr_t)(tv & VERIN_PTR_MASK);
    if (tb->len == 0) return VERIN_NULL;
    if (tb->elem_kind == VERIN_ELEM_I32) {
      int32_t* a = (int32_t*)tb->data;
      int32_t top = a[0];
      int32_t n = (int32_t)(--tb->len);
      if (n > 0) {
        int32_t last = a[n];
        int32_t i = 0;
        for (;;) {
          int32_t l = i * 2 + 1;
          if (l >= n) break;
          int32_t r = l + 1;
          int32_t best = (r < n && a[r] < a[l]) ? r : l;
          if (last <= a[best]) break;
          a[i] = a[best];
          i = best;
        }
        a[i] = last;
      }
      return verin_box_f64((double)top);
    }
    if (tb->elem_kind == VERIN_ELEM_F64) {
      double* a = (double*)tb->data;
      double top = a[0];
      int32_t n = (int32_t)(--tb->len);
      if (n > 0) {
        double last = a[n];
        int32_t i = 0;
        for (;;) {
          int32_t l = i * 2 + 1;
          if (l >= n) break;
          int32_t r = l + 1;
          int32_t best = (r < n && a[r] < a[l]) ? r : l;
          if (last <= a[best]) break;
          a[i] = a[best];
          i = best;
        }
        a[i] = last;
      }
      return verin_box_f64(top);
    }
    VerinVal top = verin_tbuf_get_i32(h, tv, 0);
    VerinVal last = verin_tbuf_pop(h, tv);
    if (tb->len > 0) {
      verin_tbuf_set_i32(h, tv, 0, last);
      int32_t i = 0, n = (int32_t)tb->len;
      for (;;) {
        int32_t best = i, l = i * 2 + 1, r = l + 1;
        if (l < n && verin_tbuf_get_f64(tv, l) < verin_tbuf_get_f64(tv, best)) best = l;
        if (r < n && verin_tbuf_get_f64(tv, r) < verin_tbuf_get_f64(tv, best)) best = r;
        if (best == i) break;
        verin_tbuf_swap(tv, i, best);
        i = best;
      }
    }
    return top;
  }
  if ((tv & VERIN_TAG_MASK) == VERIN_TAG_LIST) {
    VerinList* lst = (VerinList*)(uintptr_t)(tv & VERIN_PTR_MASK);
    if (lst->len == 0) return VERIN_NULL;
    VerinVal top = lst->items[0];
    lst->len--;
    if (lst->len > 0) {
      lst->items[0] = lst->items[lst->len];
      int32_t i = 0, n = (int32_t)lst->len;
      for (;;) {
        int32_t best = i, l = i * 2 + 1, r = l + 1;
        if (l < n && verin_unbox_f64(lst->items[l]) < verin_unbox_f64(lst->items[best])) best = l;
        if (r < n && verin_unbox_f64(lst->items[r]) < verin_unbox_f64(lst->items[best])) best = r;
        if (best == i) break;
        VerinVal tmp = lst->items[i]; lst->items[i] = lst->items[best]; lst->items[best] = tmp;
        i = best;
      }
    }
    return top;
  }
  return VERIN_NULL;
}

/* ============================================================================
 * 5. Linear-Time `glob`, Pure `path.*`, & Pure `ip.*` / `cidr`
 * ============================================================================ */

typedef struct { uint8_t kind; uint8_t ch; uint16_t cls_start; uint16_t cls_end; uint8_t neg; } VerinGlobTok;

static int32_t verin_glob_match_raw(const char* pat, uint32_t pn, const char* txt, uint32_t tn) {
  /* Fast path 1: pure literal (no *, ?, [) */
  int has_meta = 0;
  for (uint32_t i = 0; i < pn; i++) {
    char c = pat[i];
    if (c == '*' || c == '?' || c == '[') { has_meta = 1; break; }
  }
  if (!has_meta) return pn == tn && (pn == 0 || memcmp(pat, txt, pn) == 0);
  /* Fast path 2: `*.ext` (single leading `*`, rest literal without `/`) */
  if (pn >= 2 && pat[0] == '*' && pat[1] != '*') {
    int rest_lit = 1;
    for (uint32_t i = 1; i < pn; i++) {
      char c = pat[i];
      if (c == '*' || c == '?' || c == '[' || c == '/') { rest_lit = 0; break; }
    }
    if (rest_lit) {
      uint32_t slen = pn - 1;
      if (tn < slen || memchr(txt, '/', tn) != NULL) return 0;
      return memcmp(txt + (tn - slen), pat + 1, slen) == 0;
    }
  }
  /* Fast path 3: prefix + slash-globstar */
  if (pn >= 4 && pat[pn - 3] == '/' && pat[pn - 2] == '*' && pat[pn - 1] == '*') {
    uint32_t plen = pn - 3;
    int pfx_lit = 1;
    for (uint32_t i = 0; i < plen; i++) {
      char c = pat[i];
      if (c == '*' || c == '?' || c == '[') { pfx_lit = 0; break; }
    }
    if (pfx_lit) {
      return tn > plen && txt[plen] == '/' && memcmp(txt, pat, plen) == 0;
    }
    /* Fast path 3b: single leading star + literal segment (no slash) + slash-globstar */
    if (plen >= 2 && pat[0] == '*' && pat[1] != '*') {
      int seg_lit = 1;
      for (uint32_t i = 1; i < plen; i++) {
        char c = pat[i];
        if (c == '*' || c == '?' || c == '[' || c == '/') { seg_lit = 0; break; }
      }
      if (seg_lit) {
        const char* sl = (const char*)memchr(txt, '/', tn);
        if (!sl) return 0;
        uint32_t seg_len = (uint32_t)(sl - txt);
        uint32_t slen = plen - 1;
        return seg_len >= slen && memcmp(txt + (seg_len - slen), pat + 1, slen) == 0;
      }
    }
  }
  /* Fast path 4: globstar-slash + literal segment + slash-globstar */
  if (pn >= 7 && pat[0] == '*' && pat[1] == '*' && pat[2] == '/' &&
      pat[pn - 3] == '/' && pat[pn - 2] == '*' && pat[pn - 1] == '*') {
    const char* mid = pat + 3;
    uint32_t mlen = pn - 6;
    int mid_lit = 1;
    for (uint32_t i = 0; i < mlen; i++) {
      char c = mid[i];
      if (c == '*' || c == '?' || c == '[' || c == '/') { mid_lit = 0; break; }
    }
    if (mid_lit) {
      if (tn > mlen && txt[mlen] == '/' && memcmp(txt, mid, mlen) == 0) return 1;
      uint32_t pos = 0;
      while (pos + mlen + 1 < tn) {
        const char* sl = (const char*)memchr(txt + pos, '/', tn - pos);
        if (!sl) return 0;
        uint32_t next = (uint32_t)(sl - txt) + 1;
        if (next + mlen < tn && txt[next + mlen] == '/' && memcmp(txt + next, mid, mlen) == 0) return 1;
        pos = next;
      }
      return 0;
    }
  }
  /* Fast path 5: literal prefix + slash-globstar-slash + suffix (star-ext or literal) */
  for (uint32_t i = 1; i + 3 < pn; i++) {
    if (pat[i] == '/' && pat[i + 1] == '*' && pat[i + 2] == '*' && pat[i + 3] == '/') {
      int pfx_lit = 1;
      for (uint32_t k = 0; k < i; k++) {
        char c = pat[k];
        if (c == '*' || c == '?' || c == '[') { pfx_lit = 0; break; }
      }
      if (pfx_lit) {
        if (tn <= i || txt[i] != '/' || memcmp(txt, pat, i) != 0) return 0;
        const char* rest = txt + i + 1;
        uint32_t rlen = tn - i - 1;
        const char* sfx = pat + i + 4;
        uint32_t slen = pn - i - 4;
        if (slen >= 2 && sfx[0] == '*' && sfx[1] != '*') {
          int tail_lit = 1;
          for (uint32_t k = 1; k < slen; k++) {
            char c = sfx[k];
            if (c == '*' || c == '?' || c == '[' || c == '/') { tail_lit = 0; break; }
          }
          if (tail_lit) {
            uint32_t tlen = slen - 1;
            return rlen >= tlen && memcmp(rest + (rlen - tlen), sfx + 1, tlen) == 0;
          }
        } else if (slen >= 1) {
          int tail_lit = 1;
          for (uint32_t k = 0; k < slen; k++) {
            char c = sfx[k];
            if (c == '*' || c == '?' || c == '[' || c == '/') { tail_lit = 0; break; }
          }
          if (tail_lit) {
            if (rlen == slen && memcmp(rest, sfx, slen) == 0) return 1;
            return rlen > slen && rest[rlen - slen - 1] == '/' && memcmp(rest + (rlen - slen), sfx, slen) == 0;
          }
        }
      }
      break;
    }
  }
  VerinGlobTok stack_toks[128];
  VerinGlobTok* toks = pn < 128 ? stack_toks : (VerinGlobTok*)malloc(sizeof(VerinGlobTok) * (pn + 1));
  uint32_t m = 0;
  for (uint32_t i = 0; i < pn; ) {
    char c = pat[i];
    if (c == '*') {
      int dbl = 0;
      while (i < pn && pat[i] == '*') {
        if (i + 1 < pn && pat[i + 1] == '*') dbl = 1;
        i++;
      }
      if (dbl) {
        int slash_opt = (i < pn && pat[i] == '/');
        if (slash_opt) {
          i++;
          toks[m++] = (VerinGlobTok){ 4, 0, 0, 0, 0 }; /* gs_slash_enter: eps->j+2, any->j+1, '/'->j+2 */
          toks[m++] = (VerinGlobTok){ 6, 0, 0, 0, 0 }; /* gs_slash_body:  any->j, '/'->j+1 (no eps) */
        } else {
          toks[m++] = (VerinGlobTok){ 3, 0, 0, 0, 0 };
        }
      } else {
        toks[m++] = (VerinGlobTok){ 2, 0, 0, 0, 0 };
      }
    } else if (c == '?') {
      toks[m++] = (VerinGlobTok){ 1, 0, 0, 0, 0 }; i++;
    } else if (c == '[') {
      uint32_t close = i + 1;
      while (close < pn && pat[close] != ']') close++;
      if (close < pn && close > i + 1) {
        uint32_t k = i + 1; uint8_t neg = 0;
        if (pat[k] == '!' || pat[k] == '^') { neg = 1; k++; }
        toks[m++] = (VerinGlobTok){ 5, 0, (uint16_t)k, (uint16_t)close, neg };
        i = close + 1;
      } else {
        toks[m++] = (VerinGlobTok){ 0, '[', 0, 0, 0 }; i++;
      }
    } else {
      toks[m++] = (VerinGlobTok){ 0, (uint8_t)c, 0, 0, 0 }; i++;
    }
  }
  /* Fast path 6: 64-bit bit-parallel Thompson NFA for m <= 63 (zero memset, early exit on dead state) */
  if (m <= 63) {
    uint64_t q_mask = 0, star_mask = 0, dstar_mask = 0, gs_enter_mask = 0, gs_body_mask = 0, other_mask = 0;
    for (uint32_t j = 0; j < m; j++) {
      uint64_t bit = 1ULL << j;
      uint8_t k = toks[j].kind;
      if (k == 1) q_mask |= bit;
      else if (k == 2) star_mask |= bit;
      else if (k == 3) dstar_mask |= bit;
      else if (k == 4) gs_enter_mask |= bit;
      else if (k == 6) gs_body_mask |= bit;
      else other_mask |= bit;
    }
    uint64_t eps1_mask = star_mask | dstar_mask;
    uint64_t cur = 1ULL;
    for (;;) {
      uint64_t next = cur | ((cur & eps1_mask) << 1) | ((cur & gs_enter_mask) << 2);
      if (next == cur) break;
      cur = next;
    }
    for (uint32_t i = 0; i < tn; i++) {
      uint8_t ch = (uint8_t)txt[i];
      uint64_t nxt = (cur & (dstar_mask | gs_body_mask)) | ((cur & gs_enter_mask) << 1);
      if (ch == '/') {
        nxt |= ((cur & gs_enter_mask) << 2) | ((cur & gs_body_mask) << 1);
      } else {
        nxt |= (cur & star_mask) | ((cur & q_mask) << 1);
      }
      uint64_t active = cur & other_mask;
      while (active) {
        uint32_t j = (uint32_t)__builtin_ctzll(active);
        active &= active - 1;
        VerinGlobTok t = toks[j];
        if (t.kind == 0) {
          if (ch == t.ch) nxt |= 1ULL << (j + 1);
        } else if (ch != '/') {
          int hit = 0;
          for (uint32_t k = t.cls_start; k < t.cls_end; ) {
            if (k + 2 < t.cls_end && pat[k + 1] == '-') {
              if (ch >= (uint8_t)pat[k] && ch <= (uint8_t)pat[k + 2]) hit = 1;
              k += 3;
            } else {
              if (ch == (uint8_t)pat[k]) hit = 1;
              k++;
            }
          }
          if (t.neg ? !hit : hit) nxt |= 1ULL << (j + 1);
        }
      }
      if (!nxt) {
        if (pn >= 128) free(toks);
        return 0;
      }
      for (;;) {
        uint64_t closed = nxt | ((nxt & eps1_mask) << 1) | ((nxt & gs_enter_mask) << 2);
        if (closed == nxt) break;
        nxt = closed;
      }
      cur = nxt;
    }
    int32_t ans = (int32_t)((cur >> m) & 1ULL);
    if (pn >= 128) free(toks);
    return ans;
  }
  uint8_t s_cur[129], s_nxt[129];
  uint8_t* cur = m < 128 ? s_cur : (uint8_t*)malloc(m + 1);
  uint8_t* nxt = m < 128 ? s_nxt : (uint8_t*)malloc(m + 1);
  memset(cur, 0, m + 1); cur[0] = 1;
  for (uint32_t j = 0; j < m; j++) {
    if (!cur[j]) continue;
    if (toks[j].kind == 2 || toks[j].kind == 3) cur[j + 1] = 1;
    else if (toks[j].kind == 4 && j + 2 <= m) cur[j + 2] = 1;
  }
  for (uint32_t i = 0; i < tn; i++) {
    uint8_t ch = (uint8_t)txt[i];
    memset(nxt, 0, m + 1);
    for (uint32_t j = 0; j < m; j++) {
      if (!cur[j]) continue;
      VerinGlobTok t = toks[j];
      if (t.kind == 0) { if (ch == t.ch) nxt[j + 1] = 1; }
      else if (t.kind == 1) { if (ch != '/') nxt[j + 1] = 1; }
      else if (t.kind == 2) { if (ch != '/') nxt[j] = 1; }
      else if (t.kind == 3) { nxt[j] = 1; }
      else if (t.kind == 4) { nxt[j + 1] = 1; if (ch == '/' && j + 2 <= m) nxt[j + 2] = 1; }
      else if (t.kind == 6) { nxt[j] = 1; if (ch == '/') nxt[j + 1] = 1; }
      else if (t.kind == 5 && ch != '/') {
        int hit = 0;
        for (uint32_t k = t.cls_start; k < t.cls_end; ) {
          if (k + 2 < t.cls_end && pat[k + 1] == '-') {
            if (ch >= (uint8_t)pat[k] && ch <= (uint8_t)pat[k + 2]) hit = 1;
            k += 3;
          } else {
            if (ch == (uint8_t)pat[k]) hit = 1;
            k++;
          }
        }
        if (t.neg ? !hit : hit) nxt[j + 1] = 1;
      }
    }
    for (uint32_t j = 0; j < m; j++) {
      if (!nxt[j]) continue;
      if (toks[j].kind == 2 || toks[j].kind == 3) nxt[j + 1] = 1;
      else if (toks[j].kind == 4 && j + 2 <= m) nxt[j + 2] = 1;
    }
    uint8_t* tmp = cur; cur = nxt; nxt = tmp;
  }
  int32_t ans = cur[m];
  if (m >= 128) { free(cur); free(nxt); }
  if (pn >= 128) free(toks);
  return ans;
}

int32_t verin_glob_match(VerinRtHeader* h, VerinVal patv, VerinVal txtv) {
  VerinStr* p = verin_val_to_sstr(h, patv);
  VerinStr* t = verin_val_to_sstr(h, txtv);
  return verin_glob_match_raw(p->ptr, p->len, t->ptr, t->len);
}
int32_t verin_tbuf_bsearch_val(VerinVal tv, double target) {
  return verin_tbuf_bsearch(tv, target);
}

static VerinVal verin_path_norm_raw(VerinRtHeader* h, const char* p, uint32_t n) {
  if (n == 0) return verin_tag_ptr(VERIN_TAG_STR, verin_str_copy_arena(h, ".", 1));
  int abs = (p[0] == '/');
  const char** segs = (const char**)verin_arena_alloc(&h->arena, sizeof(const char*) * (n + 1));
  uint32_t* lens = (uint32_t*)verin_arena_alloc(&h->arena, sizeof(uint32_t) * (n + 1));
  uint32_t sp = 0, i = 0;
  while (i < n) {
    while (i < n && p[i] == '/') i++;
    uint32_t s = i;
    while (i < n && p[i] != '/') i++;
    uint32_t l = i - s;
    if (l == 0 || (l == 1 && p[s] == '.')) continue;
    if (l == 2 && p[s] == '.' && p[s + 1] == '.') {
      if (sp > 0 && !(lens[sp - 1] == 2 && segs[sp - 1][0] == '.' && segs[sp - 1][1] == '.')) sp--;
      else if (!abs) { segs[sp] = ".."; lens[sp] = 2; sp++; }
    } else { segs[sp] = p + s; lens[sp] = l; sp++; }
  }
  if (sp == 0) return verin_tag_ptr(VERIN_TAG_STR, verin_str_copy_arena(h, abs ? "/" : ".", 1));
  uint32_t total = (uint32_t)abs;
  for (uint32_t k = 0; k < sp; k++) total += lens[k] + (k > 0 ? 1u : 0u);
  char* out = (char*)verin_arena_alloc(&h->arena, total + 1);
  uint32_t o = 0;
  if (abs) out[o++] = '/';
  for (uint32_t k = 0; k < sp; k++) {
    if (k > 0) out[o++] = '/';
    memcpy(out + o, segs[k], lens[k]); o += lens[k];
  }
  out[o] = '\0';
  VerinStr* r = (VerinStr*)verin_arena_alloc(&h->arena, sizeof(VerinStr));
  r->rc = 1; r->len = o; r->flags = VERIN_STR_ASCII | VERIN_STR_ARENA;
  r->hash = verin_hash_bytes(out, o); r->ptr = out;
  return verin_tag_ptr(VERIN_TAG_STR, r);
}

typedef struct { int version; uint8_t bytes[16]; uint32_t v4; } VerinParsedIp;

#if defined(__SSSE3__)
typedef struct {
  uint8_t shuf[16];
  uint16_t expected_mask;
  uint8_t valid;
  uint8_t pad;
} VerinIpv4LutEntry;

static VerinIpv4LutEntry verin_ipv4_lut[256];
static int verin_ipv4_lut_ready = 0;

static void verin_init_ipv4_lut(void) {
  if (__builtin_expect(verin_ipv4_lut_ready, 1)) return;
  memset(verin_ipv4_lut, 0, sizeof(verin_ipv4_lut));
  for (int l0 = 1; l0 <= 3; l0++) {
    for (int l1 = 1; l1 <= 3; l1++) {
      for (int l2 = 1; l2 <= 3; l2++) {
        for (int l3 = 1; l3 <= 3; l3++) {
          int d0 = l0, d1 = d0 + 1 + l1, d2 = d1 + 1 + l2, end = d2 + 1 + l3;
          uint16_t mask = (uint16_t)((1u << d0) | (1u << d1) | (1u << d2) | (1u << end));
          uint8_t h = (uint8_t)(((uint32_t)mask * 58865u) >> 14);
          VerinIpv4LutEntry* e = &verin_ipv4_lut[h];
          e->expected_mask = mask;
          e->valid = 1;
          int lens[4] = { l0, l1, l2, l3 };
          int pos = 0;
          for (int o = 0; o < 4; o++) {
            int l = lens[o];
            e->shuf[o * 4 + 0] = 0x80;
            e->shuf[o * 4 + 1] = (l == 3) ? (uint8_t)(pos + 0) : 0x80;
            e->shuf[o * 4 + 2] = (l >= 2) ? (uint8_t)(pos + l - 2) : 0x80;
            e->shuf[o * 4 + 3] = (uint8_t)(pos + l - 1);
            pos += l + (o < 3 ? 1 : 0);
          }
        }
      }
    }
  }
  verin_ipv4_lut_ready = 1;
}
#endif

static int verin_ip_parse_raw(const char* raw, uint32_t n, VerinParsedIp* out) {
  while (n > 0 && verin_u8_is_ws((uint8_t)raw[0])) { raw++; n--; }
  while (n > 0 && verin_u8_is_ws((uint8_t)raw[n - 1])) n--;
  if (n == 0) return 0;
#if defined(__SSSE3__)
  if (n >= 7u && n <= 15u) {
    uint8_t buf[16] = {0};
    if (n >= 8u) {
      memcpy(buf, raw, 8);
      memcpy(buf + n - 8u, raw + n - 8u, 8);
    } else {
      memcpy(buf, raw, 4);
      memcpy(buf + 3, raw + 3, 4);
    }
    __m128i vraw = _mm_loadu_si128((const __m128i*)buf);
    uint32_t dot_mask = (uint32_t)_mm_movemask_epi8(_mm_cmpeq_epi8(vraw, _mm_set1_epi8('.')));
    uint32_t col_mask = (uint32_t)_mm_movemask_epi8(_mm_cmpeq_epi8(vraw, _mm_set1_epi8(':')));
    if (dot_mask != 0 && col_mask == 0) {
      verin_init_ipv4_lut();
      uint32_t len_mask = (1u << n) - 1u;
      uint32_t key = (dot_mask & len_mask) | (1u << n);
      uint8_t h = (uint8_t)((key * 58865u) >> 14);
      const VerinIpv4LutEntry* e = &verin_ipv4_lut[h];
      if (!e->valid || e->expected_mask != (uint16_t)key) return 0;
      __m128i digits = _mm_sub_epi8(vraw, _mm_set1_epi8('0'));
      __m128i bad = _mm_cmpgt_epi8(_mm_xor_si128(digits, _mm_set1_epi8((char)0x80)),
                                   _mm_set1_epi8((char)(9 ^ 0x80)));
      if (((uint32_t)_mm_movemask_epi8(bad) & len_mask & ~dot_mask) != 0) return 0;
      __m128i sm = _mm_loadu_si128((const __m128i*)e->shuf);
      __m128i aligned = _mm_shuffle_epi8(digits, sm);
      __m128i is_zero = _mm_cmpeq_epi8(aligned, _mm_setzero_si128());
      __m128i present = _mm_cmpgt_epi8(sm, _mm_set1_epi8(-1));
      uint32_t zp = (uint32_t)_mm_movemask_epi8(_mm_and_si128(is_zero, present));
      uint32_t pr = (uint32_t)_mm_movemask_epi8(present);
      if (((zp & 0x2222u) | ((~((pr & 0x2222u) << 1)) & (zp & 0x4444u))) != 0) return 0;
      __m128i w8 = _mm_setr_epi8(0, 100, 10, 1, 0, 100, 10, 1, 0, 100, 10, 1, 0, 100, 10, 1);
      __m128i octs32 = _mm_madd_epi16(_mm_maddubs_epi16(aligned, w8), _mm_set1_epi16(1));
      if (_mm_movemask_epi8(_mm_cmpgt_epi32(octs32, _mm_set1_epi32(255))) != 0) return 0;
      __m128i b_shuf = _mm_setr_epi8(0, 4, 8, 12, 12, 8, 4, 0, -1, -1, -1, -1, -1, -1, -1, -1);
      __m128i packed = _mm_shuffle_epi8(octs32, b_shuf);
      uint64_t both = (uint64_t)_mm_cvtsi128_si64(packed);
      uint32_t b_le = (uint32_t)both;
      out->version = 4;
      memcpy(out->bytes, &b_le, 4);
      out->v4 = (uint32_t)(both >> 32);
      return 1;
    }
  }
#endif
  if (memchr(raw, ':', n) != NULL) {
    /* IPv6 */
    uint16_t left[8], right[8]; int nl = 0, nr = 0, seen_dc = 0;
    uint32_t i = 0;
    while (i < n) {
      if (raw[i] == ':') {
        if (i + 1 < n && raw[i + 1] == ':') {
          if (seen_dc) return 0;
          seen_dc = 1; i += 2; continue;
        }
        if (i == 0 || i + 1 == n) return 0;
        i++; continue;
      }
      uint32_t val = 0, digits = 0;
      while (i < n && raw[i] != ':') {
        int d = verin_hex_nib((uint8_t)raw[i]);
        if (d < 0 || digits >= 4) return 0;
        val = (val << 4) | (uint32_t)d; digits++; i++;
      }
      if (digits == 0) return 0;
      if (!seen_dc) { if (nl >= 8) return 0; left[nl++] = (uint16_t)val; }
      else { if (nr >= 8) return 0; right[nr++] = (uint16_t)val; }
    }
    if (seen_dc) { if (nl + nr > 8) return 0; } else { if (nl != 8) return 0; }
    uint16_t g[8] = {0};
    for (int k = 0; k < nl; k++) g[k] = left[k];
    for (int k = 0; k < nr; k++) g[8 - nr + k] = right[k];
    out->version = 6; out->v4 = 0;
    for (int k = 0; k < 8; k++) { out->bytes[k * 2] = (uint8_t)(g[k] >> 8); out->bytes[k * 2 + 1] = (uint8_t)(g[k] & 0xff); }
    return 1;
  }
  /* IPv4 */
  uint8_t b[4]; int part = 0; uint32_t i = 0;
  while (part < 4) {
    if (i >= n || raw[i] < '0' || raw[i] > '9') return 0;
    if (raw[i] == '0' && i + 1 < n && raw[i + 1] >= '0' && raw[i + 1] <= '9') return 0;
    uint32_t val = 0, digits = 0;
    while (i < n && raw[i] >= '0' && raw[i] <= '9') {
      val = val * 10 + (uint32_t)(raw[i] - '0'); digits++; i++;
      if (digits > 3 || val > 255) return 0;
    }
    b[part++] = (uint8_t)val;
    if (part < 4) { if (i >= n || raw[i] != '.') return 0; i++; }
  }
  if (i != n) return 0;
  out->version = 4;
  memcpy(out->bytes, b, 4);
  out->v4 = ((uint32_t)b[0]<<24)|((uint32_t)b[1]<<16)|((uint32_t)b[2]<<8)|(uint32_t)b[3];
  return 1;
}

static int32_t verin_ip_cidr_has_raw(const char* cidr, uint32_t clen, const char* addr, uint32_t alen) {
  const char* slash = (const char*)memchr(cidr, '/', clen);
  VerinParsedIp net, ip;
  if (!verin_ip_parse_raw(addr, alen, &ip)) return 0;
  if (!slash) {
    if (!verin_ip_parse_raw(cidr, clen, &net)) return 0;
    if (net.version != ip.version) return 0;
    return memcmp(net.bytes, ip.bytes, net.version == 4 ? 4 : 16) == 0;
  }
  uint32_t nlen = (uint32_t)(slash - cidr);
  if (!verin_ip_parse_raw(cidr, nlen, &net) || net.version != ip.version) return 0;
  uint32_t plen = clen - nlen - 1;
  if (plen == 0 || plen > 3) return 0;
  uint32_t pfx = 0;
  for (uint32_t i = 0; i < plen; i++) {
    char c = slash[1 + i]; if (c < '0' || c > '9') return 0;
    pfx = pfx * 10 + (uint32_t)(c - '0');
  }
  uint32_t maxb = net.version == 4 ? 32u : 128u;
  if (pfx > maxb) return 0;
  if (net.version == 4) {
    uint32_t mask = pfx == 0 ? 0u : (0xffffffffu << (32 - pfx));
    return (net.v4 & mask) == (ip.v4 & mask);
  }
  uint32_t fb = pfx >> 3, rb = pfx & 7u;
  if (fb > 0 && memcmp(net.bytes, ip.bytes, fb) != 0) return 0;
  if (rb > 0) {
    uint8_t mask = (uint8_t)(0xffu << (8 - rb));
    if ((net.bytes[fb] & mask) != (ip.bytes[fb] & mask)) return 0;
  }
  return 1;
}

int32_t verin_ip_cidr_has(VerinRtHeader* h, VerinVal cidrv, VerinVal addrv) {
  VerinStr* sc = verin_val_to_sstr(h, cidrv);
  VerinStr* sa = verin_val_to_sstr(h, addrv);
  return verin_ip_cidr_has_raw(sc->ptr, sc->len, sa->ptr, sa->len);
}

int32_t verin_ip_is_loopback(VerinRtHeader* h, VerinVal addrv) {
  VerinStr* sa = verin_val_to_sstr(h, addrv);
  VerinParsedIp ip;
  if (!verin_ip_parse_raw(sa->ptr, sa->len, &ip)) return 0;
  if (ip.version == 4) return ip.bytes[0] == 127;
  for (int i = 0; i < 15; i++) if (ip.bytes[i] != 0) return 0;
  return ip.bytes[15] == 1;
}

static inline int verin_path_is_clean_simd(const char* p, uint32_t n) {
  if (n == 0) return 0;
  if (n == 1) return p[0] != '.';
  if (p[0] == '.' || p[n - 1u] == '/') return 0;
  uint32_t i = 0;
  uint32_t prev_slash = 0;
#if defined(__AVX2__)
  if (n >= 32u) {
    const __m256i vsl = _mm256_set1_epi8('/');
    const __m256i vdt = _mm256_set1_epi8('.');
    for (; i + 32u <= n; i += 32u) {
      __m256i v = _mm256_loadu_si256((const __m256i*)(p + i));
      uint32_t ms = (uint32_t)_mm256_movemask_epi8(_mm256_cmpeq_epi8(v, vsl));
      uint32_t md = (uint32_t)_mm256_movemask_epi8(_mm256_cmpeq_epi8(v, vdt));
      uint32_t prev_shifted = (ms << 1) | prev_slash;
      if ((prev_shifted & (ms | md)) != 0) return 0;
      prev_slash = ms >> 31;
    }
  }
#endif
#if defined(__SSE2__)
  if (n - i >= 16u) {
    const __m128i vsl = _mm_set1_epi8('/');
    const __m128i vdt = _mm_set1_epi8('.');
    for (; i + 16u <= n; i += 16u) {
      __m128i v = _mm_loadu_si128((const __m128i*)(p + i));
      uint32_t ms = (uint32_t)_mm_movemask_epi8(_mm_cmpeq_epi8(v, vsl));
      uint32_t md = (uint32_t)_mm_movemask_epi8(_mm_cmpeq_epi8(v, vdt));
      uint32_t prev_shifted = ((ms << 1) | prev_slash) & 0xffffu;
      if ((prev_shifted & (ms | md)) != 0) return 0;
      prev_slash = (ms >> 15) & 1u;
    }
  }
#elif defined(__wasm_simd128__)
  if (n - i >= 16u) {
    const v128_t vsl = wasm_i8x16_splat('/');
    const v128_t vdt = wasm_i8x16_splat('.');
    for (; i + 16u <= n; i += 16u) {
      v128_t v = wasm_v128_load(p + i);
      uint32_t ms = (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(v, vsl));
      uint32_t md = (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(v, vdt));
      uint32_t prev_shifted = ((ms << 1) | prev_slash) & 0xffffu;
      if ((prev_shifted & (ms | md)) != 0) return 0;
      prev_slash = (ms >> 15) & 1u;
    }
  }
#endif
  for (; i < n; i++) {
    char c = p[i];
    if (prev_slash && (c == '/' || c == '.')) return 0;
    prev_slash = (c == '/');
  }
  return 1;
}

VerinVal verin_path_norm(VerinRtHeader* h, VerinVal v) {
  VerinStr* s = verin_val_to_sstr(h, v);
  if (verin_path_is_clean_simd(s->ptr, s->len)) return verin_tag_ptr(VERIN_TAG_STR, s);
  return verin_path_norm_raw(h, s->ptr, s->len);
}

VerinVal verin_path_dir(VerinRtHeader* h, VerinVal v) {
  VerinStr* s = verin_val_to_sstr(h, v);
  uint32_t l = s->len; while (l > 1 && s->ptr[l - 1] == '/') l--;
  int32_t idx = verin_rfind_byte_raw((const uint8_t*)s->ptr, l, '/');
  if (idx < 0) return verin_tag_ptr(VERIN_TAG_STR, verin_str_copy_arena(h, ".", 1));
  int32_t end = idx;
  while (end > 1 && s->ptr[end - 1] == '/') end--;
  if (end == 0) return verin_tag_ptr(VERIN_TAG_STR, verin_str_copy_arena(h, "/", 1));
  return verin_str_view_arena(h, s->ptr, (uint32_t)end);
}

VerinVal verin_path_base(VerinRtHeader* h, VerinVal v) {
  VerinStr* s = verin_val_to_sstr(h, v);
  uint32_t l = s->len; while (l > 0 && s->ptr[l - 1] == '/') l--;
  if (l == 0) return verin_tag_ptr(VERIN_TAG_STR, verin_str_copy_arena(h, (s->len > 0 && s->ptr[0] == '/') ? "/" : "", (s->len > 0 && s->ptr[0] == '/') ? 1 : 0));
  int32_t idx = verin_rfind_byte_raw((const uint8_t*)s->ptr, l, '/');
  return idx < 0 ? verin_str_view_arena(h, s->ptr, l) : verin_str_view_arena(h, s->ptr + idx + 1, l - (uint32_t)idx - 1);
}

VerinVal verin_path_ext(VerinRtHeader* h, VerinVal v) {
  VerinStr* s = verin_val_to_sstr(h, v);
  uint32_t l = s->len; while (l > 0 && s->ptr[l - 1] == '/') l--;
  int32_t sl = verin_rfind_byte_raw((const uint8_t*)s->ptr, l, '/');
  uint32_t bstart = sl < 0 ? 0u : (uint32_t)(sl + 1);
  if (l <= bstart + 1u) return verin_tag_ptr(VERIN_TAG_STR, (void*)&VERIN_EMPTY_STR);
  int32_t rel = verin_rfind_byte_raw((const uint8_t*)(s->ptr + bstart + 1u), l - bstart - 1u, '.');
  if (rel < 0) return verin_tag_ptr(VERIN_TAG_STR, (void*)&VERIN_EMPTY_STR);
  uint32_t dot = bstart + 1u + (uint32_t)rel;
  return verin_str_view_arena(h, s->ptr + dot, l - dot);
}

/* ============================================================================
 * 6. Unified S2 Dispatchers (hooked into `verin_cap_call` & `verin_method_call`)
 * ============================================================================ */

static int verin_s2_cap_call(VerinRtHeader* h, const char* ns, uint32_t ns_len, const char* fn, uint32_t fn_len,
                          VerinList* args, VerinVal* out) {
  uint32_t n = args ? args->len : 0;
  VerinVal a0 = n > 0 ? args->items[0] : VERIN_NULL;
  VerinVal a1 = n > 1 ? args->items[1] : VERIN_NULL;
  VerinVal a2 = n > 2 ? args->items[2] : VERIN_NULL;
  VerinVal a3 = n > 3 ? args->items[3] : VERIN_NULL;

  /* `bytes.*` static helpers */
  if (ns_len == 5 && memcmp(ns, "bytes", 5) == 0) {
    if (fn_len == 10 && memcmp(fn, "hex.decode", 10) == 0) { *out = verin_bytes_hex_decode(h, a0); return 1; }
    if (fn_len == 13 && memcmp(fn, "base64.decode", 13) == 0) { *out = verin_bytes_base64_decode(h, a0, 0); return 1; }
    if (fn_len == 17 && memcmp(fn, "base64.url.decode", 17) == 0) { *out = verin_bytes_base64_decode(h, a0, 1); return 1; }
  }

  /* `map.new` / `map.lru` */
  if (ns_len == 3 && memcmp(ns, "map", 3) == 0) {
    if (fn_len == 3 && memcmp(fn, "new", 3) == 0) {
      int32_t cap = n > 0 ? (int32_t)verin_unbox_f64(a0) : 16;
      *out = verin_map_new(h, cap, 0); return 1;
    }
    if (fn_len == 3 && memcmp(fn, "lru", 3) == 0) {
      int32_t cap = n > 0 ? (int32_t)verin_unbox_f64(a0) : 64;
      *out = verin_map_new(h, cap, cap > 0 ? cap : 64); return 1;
    }
  }

  /* `glob.match` / `glob.compile` */
  if (ns_len == 4 && memcmp(ns, "glob", 4) == 0) {
    if (fn_len == 5 && memcmp(fn, "match", 5) == 0) {
      VerinStr* p = verin_val_to_sstr(h, a0); VerinStr* t = verin_val_to_sstr(h, a1);
      *out = verin_glob_match_raw(p->ptr, p->len, t->ptr, t->len) ? VERIN_TRUE : VERIN_FALSE; return 1;
    }
    if (fn_len == 7 && memcmp(fn, "compile", 7) == 0) {
      VerinVal r = verin_rec_new(h);
      verin_rec_set_lit(h, r, "__ssGlob", 8, VERIN_TRUE);
      verin_rec_set_lit(h, r, "pattern", 7, a0);
      *out = r; return 1;
    }
  }

  /* `path.*` */
  if (ns_len == 4 && memcmp(ns, "path", 4) == 0) {
    if (fn_len == 4 && memcmp(fn, "norm", 4) == 0) { *out = verin_path_norm(h, a0); return 1; }
    if (fn_len == 4 && memcmp(fn, "join", 4) == 0) {
      VerinStr* sa = verin_val_to_sstr(h, a0); VerinStr* sb = verin_val_to_sstr(h, a1);
      if (sa->len == 0) { *out = verin_path_norm_raw(h, sb->ptr, sb->len); return 1; }
      if (sb->len == 0) { *out = verin_path_norm_raw(h, sa->ptr, sa->len); return 1; }
      char* tmp = (char*)verin_arena_alloc(&h->arena, sa->len + sb->len + 2);
      memcpy(tmp, sa->ptr, sa->len); tmp[sa->len] = '/'; memcpy(tmp + sa->len + 1, sb->ptr, sb->len);
      *out = verin_path_norm_raw(h, tmp, sa->len + sb->len + 1); return 1;
    }
    if (fn_len == 3 && memcmp(fn, "dir", 3) == 0) { *out = verin_path_dir(h, a0); return 1; }
    if (fn_len == 4 && memcmp(fn, "base", 4) == 0) { *out = verin_path_base(h, a0); return 1; }
    if (fn_len == 3 && memcmp(fn, "ext", 3) == 0) { *out = verin_path_ext(h, a0); return 1; }
  }

  /* `ip.*` */
  if (ns_len == 2 && memcmp(ns, "ip", 2) == 0) {
    if (fn_len == 5 && memcmp(fn, "parse", 5) == 0) {
      VerinStr* s = verin_val_to_sstr(h, a0); VerinParsedIp ip;
      if (!verin_ip_parse_raw(s->ptr, s->len, &ip)) { *out = VERIN_NULL; return 1; }
      VerinVal r = verin_rec_new(h);
      verin_rec_set_lit(h, r, "version", 7, verin_box_f64((double)ip.version));
      verin_rec_set_lit(h, r, "v4", 2, verin_box_f64((double)ip.v4));
      verin_rec_set_lit(h, r, "bytes", 5, verin_make_bytes(h, ip.bytes, ip.version == 4 ? 4 : 16));
      *out = r; return 1;
    }
    if (fn_len == 8 && memcmp(fn, "cidr.has", 8) == 0) {
      VerinStr* sc = verin_val_to_sstr(h, a0); VerinStr* sa = verin_val_to_sstr(h, a1);
      *out = verin_ip_cidr_has_raw(sc->ptr, sc->len, sa->ptr, sa->len) ? VERIN_TRUE : VERIN_FALSE; return 1;
    }
    if (fn_len == 11 && memcmp(fn, "is.loopback", 11) == 0) {
      VerinStr* sa = verin_val_to_sstr(h, a0); VerinParsedIp ip;
      if (!verin_ip_parse_raw(sa->ptr, sa->len, &ip)) { *out = VERIN_FALSE; return 1; }
      if (ip.version == 4) { *out = ip.bytes[0] == 127 ? VERIN_TRUE : VERIN_FALSE; return 1; }
      int ok = (ip.bytes[15] == 1);
      for (int i = 0; i < 15; i++) if (ip.bytes[i] != 0) ok = 0;
      *out = ok ? VERIN_TRUE : VERIN_FALSE; return 1;
    }
    if (fn_len == 10 && memcmp(fn, "is.private", 10) == 0) {
      VerinStr* sa = verin_val_to_sstr(h, a0); VerinParsedIp ip;
      if (!verin_ip_parse_raw(sa->ptr, sa->len, &ip)) { *out = VERIN_FALSE; return 1; }
      if (ip.version == 4) {
        uint8_t a = ip.bytes[0], b = ip.bytes[1];
        int priv = (a == 10 || (a == 172 && b >= 16 && b <= 31) || (a == 192 && b == 168) || (a == 169 && b == 254) || a == 127);
        *out = priv ? VERIN_TRUE : VERIN_FALSE; return 1;
      }
      int lo = (ip.bytes[15] == 1); for (int i = 0; i < 15; i++) if (ip.bytes[i] != 0) lo = 0;
      int priv = ((ip.bytes[0] & 0xfe) == 0xfc) || (ip.bytes[0] == 0xfe && (ip.bytes[1] & 0xc0) == 0x80) || lo;
      *out = priv ? VERIN_TRUE : VERIN_FALSE; return 1;
    }
  }

  /* `crypto.*` modern suite */
  if (ns_len == 6 && memcmp(ns, "crypto", 6) == 0) {
    if (fn_len == 2 && memcmp(fn, "eq", 2) == 0) {
      const uint8_t *pa = NULL, *pb = NULL; uint32_t na = 0, nb = 0;
      verin_val_as_bytes(h, a0, &pa, &na); verin_val_as_bytes(h, a1, &pb, &nb);
      if (na != nb) { *out = VERIN_FALSE; return 1; }
      volatile uint8_t diff = 0;
      for (uint32_t i = 0; i < na; i++) diff |= pa[i] ^ pb[i];
      *out = diff == 0 ? VERIN_TRUE : VERIN_FALSE; return 1;
    }
    if (fn_len == 6 && memcmp(fn, "blake3", 6) == 0) {
      const uint8_t* p = NULL; uint32_t l = 0; verin_val_as_bytes(h, a0, &p, &l);
      uint8_t dig[32]; verin_blake3_raw(p, l, dig);
      char hex[65]; verin_hex_encode_raw(dig, 32, hex);
      *out = verin_tag_ptr(VERIN_TAG_STR, verin_str_copy_arena(h, hex, 64)); return 1;
    }
    if (fn_len == 12 && memcmp(fn, "blake3.bytes", 12) == 0) {
      const uint8_t* p = NULL; uint32_t l = 0; verin_val_as_bytes(h, a0, &p, &l);
      uint8_t dig[32]; verin_blake3_raw(p, l, dig);
      *out = verin_make_bytes(h, dig, 32); return 1;
    }
    if (fn_len == 12 && memcmp(fn, "sha256.bytes", 12) == 0) {
      const uint8_t* p = NULL; uint32_t l = 0; verin_val_as_bytes(h, a0, &p, &l);
      uint8_t dig[32]; verin_sha256_raw(p, l, dig);
      *out = verin_make_bytes(h, dig, 32); return 1;
    }
    if (fn_len == 6 && memcmp(fn, "sha512", 6) == 0) {
      const uint8_t* p = NULL; uint32_t l = 0; verin_val_as_bytes(h, a0, &p, &l);
      uint8_t dig[64]; verin_sha512_raw(p, l, dig);
      char hex[129]; verin_hex_encode_raw(dig, 64, hex);
      *out = verin_tag_ptr(VERIN_TAG_STR, verin_str_copy_arena(h, hex, 128)); return 1;
    }
    if (fn_len == 12 && memcmp(fn, "sha512.bytes", 12) == 0) {
      const uint8_t* p = NULL; uint32_t l = 0; verin_val_as_bytes(h, a0, &p, &l);
      uint8_t dig[64]; verin_sha512_raw(p, l, dig);
      *out = verin_make_bytes(h, dig, 64); return 1;
    }
    if (fn_len == 11 && memcmp(fn, "hmac.sha256", 11) == 0) {
      const uint8_t *pk = NULL, *pm = NULL; uint32_t lk = 0, lm = 0;
      verin_val_as_bytes(h, a0, &pk, &lk); verin_val_as_bytes(h, a1, &pm, &lm);
      uint8_t dig[32]; verin_hmac_sha256_raw(pk, lk, pm, lm, dig);
      char hex[65]; verin_hex_encode_raw(dig, 32, hex);
      *out = verin_tag_ptr(VERIN_TAG_STR, verin_str_copy_arena(h, hex, 64)); return 1;
    }
    if (fn_len == 11 && memcmp(fn, "hmac.sha512", 11) == 0) {
      const uint8_t *pk = NULL, *pm = NULL; uint32_t lk = 0, lm = 0;
      verin_val_as_bytes(h, a0, &pk, &lk); verin_val_as_bytes(h, a1, &pm, &lm);
      uint8_t dig[64]; verin_hmac_sha512_raw(pk, lk, pm, lm, dig);
      char hex[129]; verin_hex_encode_raw(dig, 64, hex);
      *out = verin_tag_ptr(VERIN_TAG_STR, verin_str_copy_arena(h, hex, 128)); return 1;
    }
    if (fn_len == 19 && memcmp(fn, "aead.aes256gcm.seal", 19) == 0) {
      const uint8_t *k=NULL,*nc=NULL,*pt=NULL,*ad=NULL; uint32_t kl=0,nl=0,pl=0,al=0;
      verin_val_as_bytes(h, a0, &k, &kl); verin_val_as_bytes(h, a1, &nc, &nl); verin_val_as_bytes(h, a2, &pt, &pl);
      if (n >= 4 && a3 != VERIN_NULL) verin_val_as_bytes(h, a3, &ad, &al);
      if (kl != 32 || nl != 12) { *out = VERIN_NULL; return 1; }
      uint8_t rk[240]; verin_aes256_expand(k, rk);
      VerinVal outv = verin_tbuf_new(h, VERIN_ELEM_U8, (int32_t)(pl + 16), (int32_t)(pl + 16), 0, VERIN_NULL);
      VerinTypedBuf* ob = (VerinTypedBuf*)(uintptr_t)(outv & VERIN_PTR_MASK);
      verin_aes256_gcm_crypt(rk, nc, pt, ob->data, pl);
      verin_aes256_gcm_tag(rk, nc, ad, al, ob->data, pl, ob->data + pl);
      *out = outv; return 1;
    }
    if (fn_len == 19 && memcmp(fn, "aead.aes256gcm.open", 19) == 0) {
      const uint8_t *k=NULL,*nc=NULL,*ct=NULL,*ad=NULL; uint32_t kl=0,nl=0,cl=0,al=0;
      verin_val_as_bytes(h, a0, &k, &kl); verin_val_as_bytes(h, a1, &nc, &nl); verin_val_as_bytes(h, a2, &ct, &cl);
      if (n >= 4 && a3 != VERIN_NULL) verin_val_as_bytes(h, a3, &ad, &al);
      if (kl != 32 || nl != 12 || cl < 16) { *out = VERIN_NULL; return 1; }
      uint8_t rk[240], exp_tag[16]; verin_aes256_expand(k, rk);
      uint32_t pl = cl - 16;
      verin_aes256_gcm_tag(rk, nc, ad, al, ct, pl, exp_tag);
      volatile uint8_t diff = 0; for (int i = 0; i < 16; i++) diff |= exp_tag[i] ^ ct[pl + i];
      if (diff != 0) { *out = VERIN_NULL; return 1; }
      VerinVal outv = verin_tbuf_new(h, VERIN_ELEM_U8, (int32_t)pl, (int32_t)pl, 0, VERIN_NULL);
      VerinTypedBuf* ob = (VerinTypedBuf*)(uintptr_t)(outv & VERIN_PTR_MASK);
      verin_aes256_gcm_crypt(rk, nc, ct, ob->data, pl);
      *out = outv; return 1;
    }
    if (fn_len == 18 && memcmp(fn, "aead.chacha20.seal", 18) == 0) {
      const uint8_t *k=NULL,*nc=NULL,*pt=NULL,*ad=NULL; uint32_t kl=0,nl=0,pl=0,al=0;
      verin_val_as_bytes(h, a0, &k, &kl); verin_val_as_bytes(h, a1, &nc, &nl); verin_val_as_bytes(h, a2, &pt, &pl);
      if (n >= 4 && a3 != VERIN_NULL) verin_val_as_bytes(h, a3, &ad, &al);
      if (kl != 32 || nl != 12) { *out = VERIN_NULL; return 1; }
      VerinVal outv = verin_tbuf_new(h, VERIN_ELEM_U8, (int32_t)(pl + 16), (int32_t)(pl + 16), 0, VERIN_NULL);
      VerinTypedBuf* ob = (VerinTypedBuf*)(uintptr_t)(outv & VERIN_PTR_MASK);
      verin_chacha20_xor(k, 1, nc, pt, ob->data, pl);
      verin_chacha20_poly1305_tag(k, nc, ad, al, ob->data, pl, ob->data + pl);
      *out = outv; return 1;
    }
    if (fn_len == 18 && memcmp(fn, "aead.chacha20.open", 18) == 0) {
      const uint8_t *k=NULL,*nc=NULL,*ct=NULL,*ad=NULL; uint32_t kl=0,nl=0,cl=0,al=0;
      verin_val_as_bytes(h, a0, &k, &kl); verin_val_as_bytes(h, a1, &nc, &nl); verin_val_as_bytes(h, a2, &ct, &cl);
      if (n >= 4 && a3 != VERIN_NULL) verin_val_as_bytes(h, a3, &ad, &al);
      if (kl != 32 || nl != 12 || cl < 16) { *out = VERIN_NULL; return 1; }
      uint32_t pl = cl - 16; uint8_t exp_tag[16];
      verin_chacha20_poly1305_tag(k, nc, ad, al, ct, pl, exp_tag);
      volatile uint8_t diff = 0; for (int i = 0; i < 16; i++) diff |= exp_tag[i] ^ ct[pl + i];
      if (diff != 0) { *out = VERIN_NULL; return 1; }
      VerinVal outv = verin_tbuf_new(h, VERIN_ELEM_U8, (int32_t)pl, (int32_t)pl, 0, VERIN_NULL);
      VerinTypedBuf* ob = (VerinTypedBuf*)(uintptr_t)(outv & VERIN_PTR_MASK);
      verin_chacha20_xor(k, 1, nc, ct, ob->data, pl);
      *out = outv; return 1;
    }
    if (fn_len == 14 && memcmp(fn, "ed25519.keygen", 14) == 0) {
      uint8_t sk[32], pk[32]; verin_random_bytes_os(h, sk, 32); verin_ed25519_pubkey(sk, pk);
      VerinVal r = verin_rec_new(h);
      verin_rec_set_lit(h, r, "publicKey", 9, verin_make_bytes(h, pk, 32));
      verin_rec_set_lit(h, r, "secretKey", 9, verin_make_bytes(h, sk, 32));
      *out = r; return 1;
    }
    if (fn_len == 12 && memcmp(fn, "ed25519.sign", 12) == 0) {
      const uint8_t *sk=NULL,*m=NULL; uint32_t skl=0,ml=0;
      verin_val_as_bytes(h, a0, &sk, &skl); verin_val_as_bytes(h, a1, &m, &ml);
      if (skl != 32) { *out = VERIN_NULL; return 1; }
      uint8_t sig[64]; verin_ed25519_sign_raw(sk, m, ml, sig);
      *out = verin_make_bytes(h, sig, 64); return 1;
    }
    if (fn_len == 14 && memcmp(fn, "ed25519.verify", 14) == 0) {
      const uint8_t *pk=NULL,*m=NULL,*sg=NULL; uint32_t pkl=0,ml=0,sgl=0;
      verin_val_as_bytes(h, a0, &pk, &pkl); verin_val_as_bytes(h, a1, &m, &ml); verin_val_as_bytes(h, a2, &sg, &sgl);
      if (pkl != 32 || sgl != 64) { *out = VERIN_FALSE; return 1; }
      *out = verin_ed25519_verify_raw(pk, m, ml, sg) ? VERIN_TRUE : VERIN_FALSE; return 1;
    }
    if (fn_len == 13 && memcmp(fn, "x25519.keygen", 13) == 0) {
      uint8_t sk[32], pk[32], base[32] = {9}; verin_random_bytes_os(h, sk, 32);
      verin_x25519_scalarmult(pk, sk, base);
      VerinVal r = verin_rec_new(h);
      verin_rec_set_lit(h, r, "publicKey", 9, verin_make_bytes(h, pk, 32));
      verin_rec_set_lit(h, r, "secretKey", 9, verin_make_bytes(h, sk, 32));
      *out = r; return 1;
    }
    if (fn_len == 13 && memcmp(fn, "x25519.shared", 13) == 0) {
      const uint8_t *sk=NULL,*pk=NULL; uint32_t skl=0,pkl=0;
      verin_val_as_bytes(h, a0, &sk, &skl); verin_val_as_bytes(h, a1, &pk, &pkl);
      if (skl != 32 || pkl != 32) { *out = VERIN_NULL; return 1; }
      uint8_t sh[32]; verin_x25519_scalarmult(sh, sk, pk);
      *out = verin_make_bytes(h, sh, 32); return 1;
    }
    if (fn_len == 11 && memcmp(fn, "hkdf.sha256", 11) == 0) {
      const uint8_t *ikm=NULL,*salt=NULL,*info=NULL; uint32_t il=0,sl=0,infl=0;
      verin_val_as_bytes(h, a0, &ikm, &il); verin_val_as_bytes(h, a1, &salt, &sl); verin_val_as_bytes(h, a2, &info, &infl);
      uint32_t olen = n >= 4 ? (uint32_t)verin_unbox_f64(a3) : 32;
      VerinVal outv = verin_tbuf_new(h, VERIN_ELEM_U8, (int32_t)olen, (int32_t)olen, 0, VERIN_NULL);
      VerinTypedBuf* ob = (VerinTypedBuf*)(uintptr_t)(outv & VERIN_PTR_MASK);
      verin_hkdf_sha256_raw(ikm, il, salt, sl, info, infl, ob->data, olen);
      *out = outv; return 1;
    }
    if (fn_len == 6 && memcmp(fn, "scrypt", 6) == 0) {
      const uint8_t *pw=NULL,*salt=NULL; uint32_t pwl=0,sl=0;
      verin_val_as_bytes(h, a0, &pw, &pwl); verin_val_as_bytes(h, a1, &salt, &sl);
      uint32_t olen = n >= 3 ? (uint32_t)verin_unbox_f64(a2) : 32;
      uint32_t N = n >= 4 ? (uint32_t)verin_unbox_f64(a3) : 16384;
      VerinVal outv = verin_tbuf_new(h, VERIN_ELEM_U8, (int32_t)olen, (int32_t)olen, 0, VERIN_NULL);
      VerinTypedBuf* ob = (VerinTypedBuf*)(uintptr_t)(outv & VERIN_PTR_MASK);
      verin_scrypt_raw(pw, pwl, salt, sl, N, 8, 1, ob->data, olen);
      *out = outv; return 1;
    }
  }

  return 0;
}

static int verin_s2_method_call(VerinRtHeader* h, const char* fn, uint32_t fn_len, VerinVal target, VerinList* args, VerinVal* out) {
  uint32_t n = args ? args->len : 0;
  VerinVal a0 = n > 0 ? args->items[0] : VERIN_NULL;
  VerinVal a1 = n > 1 ? args->items[1] : VERIN_NULL;
  VerinVal a2 = n > 2 ? args->items[2] : VERIN_NULL;
  VerinVal a3 = n > 3 ? args->items[3] : VERIN_NULL;

  /* Compiled glob object: `g.match(text)` */
  if (fn_len == 5 && memcmp(fn, "match", 5) == 0 && (target & VERIN_TAG_MASK) == VERIN_TAG_REC &&
      !(verin_as_rec(target)->flags & VERIN_REC_MAP) && verin_has_prop_lit(target, "__ssGlob", 8)) {
    VerinVal patv = verin_get_prop_lit(h, target, "pattern", 7);
    VerinStr* p = verin_val_to_sstr(h, patv); VerinStr* t = verin_val_to_sstr(h, a0);
    *out = verin_glob_match_raw(p->ptr, p->len, t->ptr, t->len) ? VERIN_TRUE : VERIN_FALSE; return 1;
  }

  /* `VerinMap` / `VerinLruMap` methods */
  if ((target & VERIN_TAG_MASK) == VERIN_TAG_REC) {
    VerinRec* r = (VerinRec*)(uintptr_t)(target & VERIN_PTR_MASK);
    if (r->flags & VERIN_REC_MAP) {
      VerinMap* m = (VerinMap*)r;
      if (fn_len == 3 && memcmp(fn, "get", 3) == 0) { *out = verin_map_get_raw(h, m, a0, 1); return 1; }
      if (fn_len == 4 && memcmp(fn, "peek", 4) == 0) { *out = verin_map_get_raw(h, m, a0, 0); return 1; }
      if (fn_len == 3 && memcmp(fn, "set", 3) == 0) { *out = verin_map_set_raw(h, m, a0, a1); return 1; }
      if (fn_len == 3 && memcmp(fn, "del", 3) == 0) { *out = verin_map_del_raw(h, m, a0) ? VERIN_TRUE : VERIN_FALSE; return 1; }
      if (fn_len == 3 && memcmp(fn, "has", 3) == 0) {
        VerinStr* ks = verin_val_to_sstr(h, a0);
        *out = verin_map_find_bucket(m, ks->ptr, ks->len, verin_str_hash(ks)) >= 0 ? VERIN_TRUE : VERIN_FALSE; return 1;
      }
      if (fn_len == 5 && memcmp(fn, "evict", 5) == 0) { *out = verin_map_evict_raw(h, m); return 1; }
      if (fn_len == 4 && memcmp(fn, "keys", 4) == 0) { *out = verin_map_keys_raw(h, m); return 1; }
    }
  }

  /* `VerinBitSet` methods */
  if ((target & VERIN_TAG_MASK) == VERIN_TAG_TBUF) {
    VerinTypedBuf* tb = (VerinTypedBuf*)(uintptr_t)(target & VERIN_PTR_MASK);
    if (tb->flags & VERIN_TBUF_BITSET) {
      if (fn_len == 3 && memcmp(fn, "set", 3) == 0) { *out = verin_bitset_set(target, (int32_t)verin_unbox_f64(a0)); return 1; }
      if (fn_len == 5 && memcmp(fn, "clear", 5) == 0) { *out = verin_bitset_clear(target, (int32_t)verin_unbox_f64(a0)); return 1; }
      if (fn_len == 4 && memcmp(fn, "test", 4) == 0) { *out = verin_bitset_test(target, (int32_t)verin_unbox_f64(a0)) ? VERIN_TRUE : VERIN_FALSE; return 1; }
      if (fn_len == 5 && memcmp(fn, "count", 5) == 0) { *out = verin_box_f64((double)verin_bitset_count(target)); return 1; }
      if (fn_len == 9 && memcmp(fn, "first.one", 9) == 0) { *out = verin_box_f64((double)verin_bitset_first_one(target)); return 1; }
      if (fn_len == 10 && memcmp(fn, "first.zero", 10) == 0) { *out = verin_box_f64((double)verin_bitset_first_zero(target)); return 1; }
      if (fn_len == 3 && memcmp(fn, "and", 3) == 0) { *out = verin_bitset_binop(h, target, a0, 0); return 1; }
      if (fn_len == 2 && memcmp(fn, "or", 2) == 0) { *out = verin_bitset_binop(h, target, a0, 1); return 1; }
    }
  }

  /* `u8.is.*` byte predicates & `n.has.bit(mask)` on numeric values */
  if ((target & VERIN_QNAN_MASK) != VERIN_QNAN_MASK) {
    int32_t b = (int32_t)verin_unbox_f64(target);
    if (fn_len == 7 && memcmp(fn, "has.bit", 7) == 0) {
      *out = (((uint32_t)(int64_t)verin_unbox_f64(target)) & ((uint32_t)(int64_t)verin_unbox_f64(a0))) != 0u ? VERIN_TRUE : VERIN_FALSE;
      return 1;
    }
    if (fn_len == 8 && memcmp(fn, "is.digit", 8) == 0) { *out = verin_u8_is_digit(b) ? VERIN_TRUE : VERIN_FALSE; return 1; }
    if (fn_len == 6 && memcmp(fn, "is.hex", 6) == 0) { *out = verin_u8_is_hex(b) ? VERIN_TRUE : VERIN_FALSE; return 1; }
    if (fn_len == 8 && memcmp(fn, "is.alpha", 8) == 0) { *out = verin_u8_is_alpha(b) ? VERIN_TRUE : VERIN_FALSE; return 1; }
    if (fn_len == 8 && memcmp(fn, "is.alnum", 8) == 0) { *out = verin_u8_is_alnum(b) ? VERIN_TRUE : VERIN_FALSE; return 1; }
    if (fn_len == 5 && memcmp(fn, "is.ws", 5) == 0) { *out = verin_u8_is_ws(b) ? VERIN_TRUE : VERIN_FALSE; return 1; }
    if (fn_len == 8 && memcmp(fn, "is.ascii", 8) == 0) { *out = verin_u8_is_ascii(b) ? VERIN_TRUE : VERIN_FALSE; return 1; }
  }

  /* `Cursor` extended scanners */
  if ((target & VERIN_TAG_MASK) == VERIN_TAG_CURSOR) {
    if (fn_len == 11 && memcmp(fn, "take.digits", 11) == 0) { *out = verin_cursor_take_digits(h, target); return 1; }
    if (fn_len == 10 && memcmp(fn, "take.ident", 10) == 0) { *out = verin_cursor_take_ident(h, target); return 1; }
    if (fn_len == 14 && memcmp(fn, "take.until.any", 14) == 0) { *out = verin_cursor_take_until_any(h, target, a0); return 1; }
    if (fn_len == 13 && memcmp(fn, "skip.while.in", 13) == 0) { *out = verin_box_f64((double)verin_cursor_skip_while_in(h, target, a0)); return 1; }
    if (fn_len == 12 && memcmp(fn, "read.u64.dec", 12) == 0) { *out = verin_cursor_read_u64_dec(target); return 1; }
    if (fn_len == 12 && memcmp(fn, "read.u64.hex", 12) == 0) { *out = verin_cursor_read_u64_hex(target); return 1; }
    if ((fn_len == 12 && memcmp(fn, "read.uleb128", 12) == 0) || (fn_len == 11 && memcmp(fn, "read.varint", 11) == 0)) {
      *out = verin_cursor_read_uleb128(target); return 1;
    }
    if (fn_len == 11 && memcmp(fn, "read.zigzag", 11) == 0) { *out = verin_cursor_read_zigzag(target); return 1; }
    if (fn_len == 9 && memcmp(fn, "read.bits", 9) == 0) { *out = verin_cursor_read_bits(target, (int32_t)verin_unbox_f64(a0)); return 1; }
  }

  /* Typed-array `bsearch` / `heap.push` / `heap.pop` & `bytes.builder` varints */
  if ((target & VERIN_TAG_MASK) == VERIN_TAG_TBUF || (target & VERIN_TAG_MASK) == VERIN_TAG_LIST) {
    if (fn_len == 7 && memcmp(fn, "bsearch", 7) == 0) { *out = verin_box_f64((double)verin_tbuf_bsearch(target, verin_unbox_f64(a0))); return 1; }
    if (fn_len == 9 && memcmp(fn, "heap.push", 9) == 0) { *out = verin_tbuf_heap_push(h, target, a0); return 1; }
    if (fn_len == 8 && memcmp(fn, "heap.pop", 8) == 0) { *out = verin_tbuf_heap_pop(h, target); return 1; }
  }
  if ((target & VERIN_TAG_MASK) == VERIN_TAG_TBUF) {
    if ((fn_len == 12 && memcmp(fn, "push.uleb128", 12) == 0) || (fn_len == 11 && memcmp(fn, "push.varint", 11) == 0)) {
      *out = verin_tbuf_push_uleb128(h, target, verin_unbox_f64(a0)); return 1;
    }
    if (fn_len == 11 && memcmp(fn, "push.zigzag", 11) == 0) {
      *out = verin_tbuf_push_zigzag(h, target, verin_unbox_f64(a0)); return 1;
    }
  }

  /* Multi-needle string predicates: `s.has.any(list)`, `s.starts.any(list)`, `s.ends.any(list)` */
  if ((target & VERIN_TAG_MASK) == VERIN_TAG_STR && (a0 & VERIN_TAG_MASK) == VERIN_TAG_LIST) {
    if (fn_len == 7 && memcmp(fn, "has.any", 7) == 0) {
      VerinList* nl = verin_as_list(a0);
      for (uint32_t i = 0; i < nl->len; i++) {
        if (verin_str_index_of(h, target, nl->items[i], 0) >= 0) { *out = VERIN_TRUE; return 1; }
      }
      *out = VERIN_FALSE; return 1;
    }
    if (fn_len == 10 && memcmp(fn, "starts.any", 10) == 0) {
      VerinList* nl = verin_as_list(a0);
      for (uint32_t i = 0; i < nl->len; i++) {
        if (verin_str_starts(h, target, nl->items[i])) { *out = VERIN_TRUE; return 1; }
      }
      *out = VERIN_FALSE; return 1;
    }
    if (fn_len == 8 && memcmp(fn, "ends.any", 8) == 0) {
      VerinList* nl = verin_as_list(a0);
      for (uint32_t i = 0; i < nl->len; i++) {
        if (verin_str_ends(h, target, nl->items[i])) { *out = VERIN_TRUE; return 1; }
      }
      *out = VERIN_FALSE; return 1;
    }
  }

  /* `bytes.*` methods (on `bytes`/VerinTypedBuf, also works on `str` for CRC/hex/base64/xor!) */
  if ((target & VERIN_TAG_MASK) == VERIN_TAG_TBUF || (target & VERIN_TAG_MASK) == VERIN_TAG_STR) {
    if ((target & VERIN_TAG_MASK) == VERIN_TAG_TBUF) {
      if (fn_len == 4 && memcmp(fn, "find", 4) == 0) { *out = verin_box_f64((double)verin_bytes_find(h, target, (int32_t)verin_unbox_f64(a0), n >= 2 ? (int32_t)verin_unbox_f64(a1) : 0)); return 1; }
      if (fn_len == 9 && memcmp(fn, "find.last", 9) == 0) { *out = verin_box_f64((double)verin_bytes_find_last(h, target, (int32_t)verin_unbox_f64(a0))); return 1; }
      if (fn_len == 5 && memcmp(fn, "count", 5) == 0) { *out = verin_box_f64((double)verin_bytes_count(h, target, (int32_t)verin_unbox_f64(a0))); return 1; }
      if (fn_len == 2 && memcmp(fn, "eq", 2) == 0) { *out = verin_bytes_eq(h, target, a0) ? VERIN_TRUE : VERIN_FALSE; return 1; }
      if (fn_len == 3 && memcmp(fn, "cmp", 3) == 0) { *out = verin_box_f64((double)verin_bytes_cmp(h, target, a0)); return 1; }
      if (fn_len == 6 && memcmp(fn, "starts", 6) == 0) { *out = verin_bytes_starts(h, target, a0) ? VERIN_TRUE : VERIN_FALSE; return 1; }
      if (fn_len == 4 && memcmp(fn, "ends", 4) == 0) { *out = verin_bytes_ends(h, target, a0) ? VERIN_TRUE : VERIN_FALSE; return 1; }
      if (fn_len == 4 && memcmp(fn, "copy", 4) == 0) {
        *out = verin_box_f64((double)verin_bytes_copy(h, target, (int32_t)verin_unbox_f64(a0), a1,
          n >= 3 ? (int32_t)verin_unbox_f64(a2) : 0, n >= 4 ? (int32_t)verin_unbox_f64(a3) : -1));
        return 1;
      }
    }
    if (fn_len == 10 && memcmp(fn, "find.bytes", 10) == 0) { *out = verin_box_f64((double)verin_bytes_find_bytes(h, target, a0, n >= 2 ? (int32_t)verin_unbox_f64(a1) : 0)); return 1; }
    if (fn_len == 8 && memcmp(fn, "find.any", 8) == 0) { *out = verin_box_f64((double)verin_bytes_find_any(h, target, a0, n >= 2 ? (int32_t)verin_unbox_f64(a1) : 0)); return 1; }
    if (fn_len == 3 && memcmp(fn, "xor", 3) == 0) { *out = verin_bytes_xor(h, target, a0); return 1; }
    if (fn_len == 10 && memcmp(fn, "hex.encode", 10) == 0) { *out = verin_bytes_hex_encode(h, target); return 1; }
    if (fn_len == 13 && memcmp(fn, "base64.encode", 13) == 0) { *out = verin_bytes_base64_encode(h, target, 0); return 1; }
    if (fn_len == 17 && memcmp(fn, "base64.url.encode", 17) == 0) { *out = verin_bytes_base64_encode(h, target, 1); return 1; }
    if (fn_len == 10 && memcmp(fn, "utf8.valid", 10) == 0) { *out = verin_bytes_utf8_valid(h, target) ? VERIN_TRUE : VERIN_FALSE; return 1; }
    if (fn_len == 5 && memcmp(fn, "crc32", 5) == 0) { *out = verin_box_f64(verin_bytes_crc32(h, target)); return 1; }
    if (fn_len == 6 && memcmp(fn, "crc32c", 6) == 0) { *out = verin_box_f64(verin_bytes_crc32c(h, target)); return 1; }
    if (fn_len == 8 && memcmp(fn, "xxhash32", 8) == 0) { *out = verin_box_f64(verin_bytes_xxhash32(h, target, n >= 1 ? (uint32_t)verin_unbox_f64(a0) : 0u)); return 1; }
    if (fn_len == 8 && memcmp(fn, "xxhash64", 8) == 0) { *out = verin_bytes_xxhash64(h, target, n >= 1 ? (uint64_t)verin_unbox_f64(a0) : 0ULL); return 1; }
  }

  return 0;
}
