/// FNV-1a 32-bit Hash Function (MIT / Public Domain — Fowler-Noll-Vo, sindresorhus/fnv1a).
/// Uses Wave 9 hardware 32-bit `math.imul` for exact unsigned 32-bit prime multiplication!

fn fnv1a_32(s: str): int {
  h = 2166136261
  for i in 0..s.len {
    h = math.imul(math.bxor(h, s.charCode(i)), 16777619)
  }
  return h
}

fn to_hex8(n: int): str {
  digits = "0123456789abcdef"
  out = ""
  for k in 0..8 {
    shift = (7 - k) * 4
    nib = math.band(math.bshr(n, shift), 15)
    out = out + digits.slice(nib, nib + 1)
  }
  return out
}

view hash(s: str): int = fnv1a_32(s)
view hex(s: str): str = to_hex8(fnv1a_32(s))

state ready {
  on digest(s: str) -> done(fnv1a_32(s))
}

final state done(hash)
