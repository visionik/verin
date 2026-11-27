/// MurmurHash3 x86_32 Non-Cryptographic Hash (MIT / Public Domain — Austin Appleby).
/// Uses Wave 9 hardware 32-bit unsigned intrinsics (`math.imul`, `math.rotl`, `math.uadd`)
/// -> compiles to native `imul` / `rol` / `add` instructions on LLVM and `i32.mul`/`i32.rotl` on WASM!

fn murmur3_32(s: str, seed: int): int {
  c1 = 3432918353
  c2 = 461845907
  n = s.len
  h = math.uadd(seed, 0)
  nblocks = int(math.floor(n / 4))
  for b in 0..nblocks {
    p = b * 4
    k = math.bor(
      math.bor(s.charCode(p), math.bshl(s.charCode(p + 1), 8)),
      math.bor(math.bshl(s.charCode(p + 2), 16), math.bshl(s.charCode(p + 3), 24))
    )
    k = math.imul(k, c1)
    k = math.rotl(k, 15)
    k = math.imul(k, c2)
    h = math.bxor(h, k)
    h = math.rotl(h, 13)
    h = math.uadd(math.imul(h, 5), 3864292196)
  }
  tail = nblocks * 4
  rem = n - tail
  k1 = 0
  if rem == 3 {
    k1 = math.bxor(k1, math.bshl(s.charCode(tail + 2), 16))
  }
  if rem >= 2 {
    k1 = math.bxor(k1, math.bshl(s.charCode(tail + 1), 8))
  }
  if rem >= 1 {
    k1 = math.bxor(k1, s.charCode(tail))
    k1 = math.imul(k1, c1)
    k1 = math.rotl(k1, 15)
    k1 = math.imul(k1, c2)
    h = math.bxor(h, k1)
  }
  h = math.bxor(h, n)
  h = math.bxor(h, math.bshr(h, 16))
  h = math.imul(h, 2246822507)
  h = math.bxor(h, math.bshr(h, 13))
  h = math.imul(h, 3266489909)
  h = math.bxor(h, math.bshr(h, 16))
  return h
}

view hash32(s: str, seed: int = 0): int = murmur3_32(s, seed)

state ready {
  on digest(s: str, seed: int) -> done(murmur3_32(s, seed))
}

final state done(hash)
