/// Port of Yann Collet's xxHash32 Fast Non-Cryptographic Hash (BSD-2-Clause License).
/// Spec: https://github.com/Cyan4973/xxHash/blob/dev/doc/xxhash_spec.md
///
/// Uses Wave 9 hardware 32-bit unsigned intrinsics (`math.imul`, `math.rotl`, `math.uadd`)
/// -> compiles to single-instruction `imul`, `rol`, `add` on LLVM Native and `i32.mul`/`i32.rotl`/`i32.add` on WASM!
/// Matches reference `XXH32("", 0) == 0x02CC5D05` and `XXH32("statescript", 0)` bit-for-bit!

fn read_u32_le(s: str, p: int): int {
  return math.bor(
    math.bor(s.charCode(p), math.bshl(s.charCode(p + 1), 8)),
    math.bor(math.bshl(s.charCode(p + 2), 16), math.bshl(s.charCode(p + 3), 24))
  )
}

fn xxhash32_str(s: str, seed: int): int {
  p1 = 2654435761
  p2 = 2246822519
  p3 = 3266489917
  p4 = 668265263
  p5 = 374761393
  n = s.len
  p = 0
  h = 0
  if n >= 16 {
    v1 = math.uadd(math.uadd(seed, p1), p2)
    v2 = math.uadd(seed, p2)
    v3 = math.uadd(seed, 0)
    v4 = math.uadd(seed, 0 - p1)
    lim = n - 16
    for _k in 0..n {
      if p > lim { break }
      v1 = math.imul(math.rotl(math.uadd(v1, math.imul(read_u32_le(s, p), p2)), 13), p1)
      v2 = math.imul(math.rotl(math.uadd(v2, math.imul(read_u32_le(s, p + 4), p2)), 13), p1)
      v3 = math.imul(math.rotl(math.uadd(v3, math.imul(read_u32_le(s, p + 8), p2)), 13), p1)
      v4 = math.imul(math.rotl(math.uadd(v4, math.imul(read_u32_le(s, p + 12), p2)), 13), p1)
      p += 16
    }
    h = math.uadd(math.uadd(math.rotl(v1, 1), math.rotl(v2, 7)), math.uadd(math.rotl(v3, 12), math.rotl(v4, 18)))
  } else {
    h = math.uadd(seed, p5)
  }
  h = math.uadd(h, n)
  for _w in 0..4 {
    if p + 4 > n { break }
    h = math.imul(math.rotl(math.uadd(h, math.imul(read_u32_le(s, p), p3)), 17), p4)
    p += 4
  }
  for _b in 0..4 {
    if p >= n { break }
    h = math.imul(math.rotl(math.uadd(h, math.imul(s.charCode(p), p5)), 11), p1)
    p += 1
  }
  h = math.imul(math.bxor(h, math.bshr(h, 15)), p2)
  h = math.imul(math.bxor(h, math.bshr(h, 13)), p3)
  h = math.bxor(h, math.bshr(h, 16))
  return h
}

view hash32(s: str, seed: int = 0): int = xxhash32_str(s, seed)

state ready {
  on digest(s: str, seed: int) -> done(xxhash32_str(s, seed))
}

final state done(hash)
