/// Port of Yann Collet's xxHash32 Fast Non-Cryptographic Hash (BSD-2-Clause License).
/// Spec: https://github.com/Cyan4973/xxHash/blob/dev/doc/xxhash_spec.md
///
/// Idiomatic StateScript v0.5: hex literals, `u32` typed locals, zero-underscore `.byte()`,
/// `repeat until limit`, and uniform piped `| wrap.add | wrap.mul | rotl | bxor` compiled
/// directly to hardware `imul`/`rol`/`add` (LLVM) and `i32.mul`/`i32.rotl`/`i32.add` (WASM)!

fn read_u32_le(s: str, p: i32): u32 {
  return s.byte(p)
    .bor(s.byte(p + 1).shl(8))
    .bor(s.byte(p + 2).shl(16))
    .bor(s.byte(p + 3).shl(24))
}

fn xxhash32_str(s: str, seed: u32): u32 {
  p1: u32 = 0x9E37_79B1
  p2: u32 = 0x85EB_CA77
  p3: u32 = 0xC2B2_AE3D
  p4: u32 = 0x27D4_EB2F
  p5: u32 = 0x1656_67B1
  n = s.len
  p = 0
  h: u32 = 0
  if n >= 16 {
    v1: u32 = seed.wrap.add(p1).wrap.add(p2)
    v2: u32 = seed.wrap.add(p2)
    v3: u32 = u32(seed)
    v4: u32 = seed.wrap.sub(p1)
    lim = n - 16
    repeat until p > lim limit 1_000_000 {
      v1 = v1 | wrap.add(read_u32_le(s, p).wrap.mul(p2)) | rotl(13) | wrap.mul(p1)
      v2 = v2 | wrap.add(read_u32_le(s, p + 4).wrap.mul(p2)) | rotl(13) | wrap.mul(p1)
      v3 = v3 | wrap.add(read_u32_le(s, p + 8).wrap.mul(p2)) | rotl(13) | wrap.mul(p1)
      v4 = v4 | wrap.add(read_u32_le(s, p + 12).wrap.mul(p2)) | rotl(13) | wrap.mul(p1)
      p += 16
    }
    h = v1.rotl(1).wrap.add(v2.rotl(7)).wrap.add(v3.rotl(12).wrap.add(v4.rotl(18)))
  } else {
    h = seed.wrap.add(p5)
  }
  h = h.wrap.add(n)
  repeat until p + 4 > n limit 4 {
    h = h | wrap.add(read_u32_le(s, p).wrap.mul(p3)) | rotl(17) | wrap.mul(p4)
    p += 4
  }
  repeat until p >= n limit 4 {
    h = h | wrap.add(s.byte(p).wrap.mul(p5)) | rotl(11) | wrap.mul(p1)
    p += 1
  }
  return h
    | bxor(.shr(15)) | wrap.mul(p2)
    | bxor(.shr(13)) | wrap.mul(p3)
    | bxor(.shr(16))
}

view hash32(s: str, seed: u32 = 0): u32 = xxhash32_str(s, seed)

state ready {
  on digest(s: str, seed: u32) -> done(xxhash32_str(s, seed))
}

final state done(hash)
