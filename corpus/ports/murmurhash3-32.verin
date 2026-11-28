/// MurmurHash3 x86_32 Non-Cryptographic Hash (MIT / Public Domain — Austin Appleby).
/// Idiomatic StateScript v0.5: hex literals, `u32` locals, `.byte()`, and piped
/// `| wrap.mul | rotl | bxor | wrap.add` compiling to single-instruction ALU ops!

fn murmur3_32(s: str, seed: u32): u32 {
  c1: u32 = 0xCC9E_2D51
  c2: u32 = 0x1B87_3593
  n = s.len
  h: u32 = u32(seed)
  nblocks = int(math.floor(n / 4))
  for b in 0..nblocks {
    p = b * 4
    k = s.byte(p)
      .bor(s.byte(p + 1).shl(8))
      .bor(s.byte(p + 2).shl(16))
      .bor(s.byte(p + 3).shl(24))
      | wrap.mul(c1) | rotl(15) | wrap.mul(c2)
    h = h | bxor(k) | rotl(13) | wrap.mul(5) | wrap.add(0xE654_6B64)
  }
  tail = nblocks * 4
  rem = n - tail
  k1: u32 = 0
  if rem == 3 { k1 = k1.bxor(s.byte(tail + 2).shl(16)) }
  if rem >= 2 { k1 = k1.bxor(s.byte(tail + 1).shl(8)) }
  if rem >= 1 {
    k1 = k1.bxor(s.byte(tail)) | wrap.mul(c1) | rotl(15) | wrap.mul(c2)
    h = h.bxor(k1)
  }
  return h
    | bxor(n)
    | bxor(.shr(16)) | wrap.mul(0x85EB_CA6B)
    | bxor(.shr(13)) | wrap.mul(0xC2B2_AE35)
    | bxor(.shr(16))
}

view hash32(s: str, seed: u32 = 0): u32 = murmur3_32(s, seed)

state ready {
  on digest(s: str, seed: u32) -> done(murmur3_32(s, seed))
}

final state done(hash)
