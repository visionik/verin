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

// verin_bytes_find_last, verin_bytes_find_bytes, verin_bytes_find_any, verin_bytes_count, verin_bytes_eq, verin_bytes_cmp migrated to packages/std/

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

// verin_bytes_copy migrated to packages/std/bytes.verin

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

// verin_hex_nib, verin_bytes_{hex,base64,utf8,crc32,crc32c} migrated to packages/std/


// verin_bytes_xxhash32, verin_bytes_xxhash64 migrated to packages/std/checksum.verin

/* ============================================================================
 * 2. `crypto.*` — Zero-Dep C11 BLAKE3, SHA-512, HMAC, HKDF, scrypt,
 *    ChaCha20-Poly1305, AES-256-GCM, X25519, & Ed25519
 * ============================================================================ */

/* --- 2a. BLAKE3 migrated to packages/std/crypto.verin (8-way u32x8 SIMD) --- */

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

// verin_hmac_sha256_raw, verin_hmac_sha512_raw, verin_hkdf_sha256_raw, verin_pbkdf2_sha256,
// verin_salsa20_8, verin_scrypt_blockmix, verin_scrypt_raw migrated to packages/std/crypto.verin!

// ChaCha20-Poly1305 AEAD migrated to packages/std/crypto.verin!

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

// Curve25519 (X25519 + Ed25519) migrated to packages/std/crypto.verin!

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
 * 3. `Cursor` Sub-Byte Bit Reader (u8.is.* and extended Cursor scanners migrated to packages/std/)
 * ============================================================================ */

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

// verin_tbuf_push_uleb128 and verin_tbuf_push_zigzag migrated to packages/std/bytes.verin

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

// Direct calls inlined in Fast WASM & LLVM Native; static inline kept for dynamic verin_s2_method_call fallback.
static inline VerinVal verin_bitset_set(VerinVal bv, int32_t i) {
  if (__builtin_expect((bv & VERIN_TAG_MASK) != VERIN_TAG_TBUF, 0)) return bv;
  VerinTypedBuf* tb = (VerinTypedBuf*)(uintptr_t)(bv & VERIN_PTR_MASK);
  if (i >= 0 && (uint32_t)i < tb->len) ((uint64_t*)tb->data)[(uint32_t)i >> 6] |= 1ULL << (i & 63);
  return bv;
}
static inline VerinVal verin_bitset_clear(VerinVal bv, int32_t i) {
  if (__builtin_expect((bv & VERIN_TAG_MASK) != VERIN_TAG_TBUF, 0)) return bv;
  VerinTypedBuf* tb = (VerinTypedBuf*)(uintptr_t)(bv & VERIN_PTR_MASK);
  if (i >= 0 && (uint32_t)i < tb->len) ((uint64_t*)tb->data)[(uint32_t)i >> 6] &= ~(1ULL << (i & 63));
  return bv;
}
static inline int32_t verin_bitset_test(VerinVal bv, int32_t i) {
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

// Typed-array bsearch, heap.push, heap.pop migrated to packages/std/collections.verin

// glob, path, ip, bsearch, heap migrated to packages/std/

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

  /* bytes.{hex,base64,base64.url}.decode migrated to packages/std/encoding.verin */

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

  // glob.match, glob.compile, path.*, ip.* migrated to packages/std/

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
    // blake3 and blake3.bytes migrated to packages/std/crypto.verin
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
    // hmac.sha256, hmacSha256, hmac.sha512 migrated to packages/std/crypto.verin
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
    if (fn_len == 11 && memcmp(fn, "randomBytes", 11) == 0) {
      int32_t rlen = n > 0 ? (int32_t)verin_unbox_f64(a0) : 32;
      if (rlen < 0) rlen = 0;
      VerinVal outv = verin_tbuf_new(h, VERIN_ELEM_U8, rlen, rlen, 0, VERIN_NULL);
      VerinTypedBuf* ob = (VerinTypedBuf*)(uintptr_t)(outv & VERIN_PTR_MASK);
      if (rlen > 0) verin_random_bytes_os(h, ob->data, (size_t)rlen);
      *out = outv; return 1;
    }
    // ed25519.*, x25519.*, hkdf.sha256 and scrypt migrated to packages/std/crypto.verin
  }

  return 0;
}

static int verin_s2_method_call(VerinRtHeader* h, const char* fn, uint32_t fn_len, VerinVal target, VerinList* args, VerinVal* out) {
  uint32_t n = args ? args->len : 0;
  VerinVal a0 = n > 0 ? args->items[0] : VERIN_NULL;
  VerinVal a1 = n > 1 ? args->items[1] : VERIN_NULL;

  // Compiled glob g.match(text) migrated to packages/std/glob.verin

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

  /* `n.has.bit(mask)` on numeric values (u8.is.* migrated to packages/std/) */
  if ((target & VERIN_QNAN_MASK) != VERIN_QNAN_MASK) {
    if (fn_len == 7 && memcmp(fn, "has.bit", 7) == 0) {
      *out = (((uint32_t)(int64_t)verin_unbox_f64(target)) & ((uint32_t)(int64_t)verin_unbox_f64(a0))) != 0u ? VERIN_TRUE : VERIN_FALSE;
      return 1;
    }
  }

  /* `Cursor` sub-byte bit reader (extended scanners migrated to packages/std/cursor.verin) */
  if ((target & VERIN_TAG_MASK) == VERIN_TAG_CURSOR) {
    if (fn_len == 9 && memcmp(fn, "read.bits", 9) == 0) { *out = verin_cursor_read_bits(target, (int32_t)verin_unbox_f64(a0)); return 1; }
  }

  // bsearch, heap.push/pop, push.uleb128/zigzag, has/starts/ends.any migrated to packages/std/

  /* `bytes.*` methods (on `bytes`/VerinTypedBuf, also works on `str` for CRC/hex/base64/xor!) */
  if ((target & VERIN_TAG_MASK) == VERIN_TAG_TBUF || (target & VERIN_TAG_MASK) == VERIN_TAG_STR) {
    if ((target & VERIN_TAG_MASK) == VERIN_TAG_TBUF) {
      if (fn_len == 4 && memcmp(fn, "find", 4) == 0) { *out = verin_box_f64((double)verin_bytes_find(h, target, (int32_t)verin_unbox_f64(a0), n >= 2 ? (int32_t)verin_unbox_f64(a1) : 0)); return 1; }
      // find.last, count, eq, cmp, copy migrated to packages/std/
      if (fn_len == 6 && memcmp(fn, "starts", 6) == 0) { *out = verin_bytes_starts(h, target, a0) ? VERIN_TRUE : VERIN_FALSE; return 1; }
      if (fn_len == 4 && memcmp(fn, "ends", 4) == 0) { *out = verin_bytes_ends(h, target, a0) ? VERIN_TRUE : VERIN_FALSE; return 1; }
    }
    // find.bytes, find.any migrated to packages/std/bytes.verin
    if (fn_len == 3 && memcmp(fn, "xor", 3) == 0) { *out = verin_bytes_xor(h, target, a0); return 1; }
    // hex.encode, base64.encode, utf8.valid, crc32, crc32c, xxhash32, xxhash64 migrated to packages/std/
  }

  return 0;
}
