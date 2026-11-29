/* Reference implementation modeled on veorq/SipHash HalfSipHash-2-4 (CC0 / MIT License)
 * https://github.com/veorq/SipHash
 * 32-bit keyed PRF (HalfSipHash-2-4) for HashDoS-resistant hash tables.
 */
#include <stddef.h>
#include <stdint.h>

static inline uint32_t rotl32(uint32_t x, int b) {
  return (x << b) | (x >> (32 - b));
}

#define HALF_SIPROUND(v0, v1, v2, v3) do { \
  v0 += v1; v1 = rotl32(v1, 5); v1 ^= v0; v0 = rotl32(v0, 16); \
  v2 += v3; v3 = rotl32(v3, 8); v3 ^= v2; \
  v0 += v3; v3 = rotl32(v3, 7); v3 ^= v0; \
  v2 += v1; v1 = rotl32(v1, 13); v1 ^= v2; v2 = rotl32(v2, 16); \
} while (0)

static uint32_t halfsiphash24(const uint8_t *in, size_t inlen, uint32_t k0, uint32_t k1) {
  uint32_t v0 = 0, v1 = 0, v2 = 0x6c796765u, v3 = 0x74656462u;
  v3 ^= k1; v2 ^= k0; v1 ^= k1; v0 ^= k0;
  size_t full = inlen & ~(size_t)3;
  for (size_t i = 0; i < full; i += 4) {
    uint32_t m = (uint32_t)in[i] | ((uint32_t)in[i + 1] << 8) | ((uint32_t)in[i + 2] << 16) | ((uint32_t)in[i + 3] << 24);
    v3 ^= m;
    HALF_SIPROUND(v0, v1, v2, v3);
    HALF_SIPROUND(v0, v1, v2, v3);
    v0 ^= m;
  }
  uint32_t b = ((uint32_t)inlen) << 24;
  size_t rem = inlen - full;
  if (rem >= 3) b |= ((uint32_t)in[full + 2]) << 16;
  if (rem >= 2) b |= ((uint32_t)in[full + 1]) << 8;
  if (rem >= 1) b |= ((uint32_t)in[full]);
  v3 ^= b;
  HALF_SIPROUND(v0, v1, v2, v3);
  HALF_SIPROUND(v0, v1, v2, v3);
  v0 ^= b;
  v2 ^= 0xffu;
  HALF_SIPROUND(v0, v1, v2, v3);
  HALF_SIPROUND(v0, v1, v2, v3);
  HALF_SIPROUND(v0, v1, v2, v3);
  HALF_SIPROUND(v0, v1, v2, v3);
  return v1 ^ v3;
}
