/// Port of SheetJS/js-adler32 (Apache-2.0 License) — RFC 1950 Adler-32 Checksum.
/// Upstream: https://github.com/SheetJS/sheetjs/blob/master/packages/adler-32/adler32.js
///
/// Fast deferred-modulo RFC 1950 zlib Adler-32 checksum:
/// - `adler32_str(s, seed)`: computes unsigned 32-bit Adler-32 over string bytes
/// - `adler32_bytes(bs, seed)`: computes unsigned 32-bit Adler-32 over byte lists
/// - Supports streaming seed chaining (`seed = 1` default per RFC 1950 §9).

fn adler32_str_fn(s: str, seed: int): int {
  a = math.band(seed, 65535)
  b = math.band(math.bshr(seed, 16), 65535)
  n = s.len
  i = 0
  for _blk in 0..n {
    if i >= n { break }
    rem = n - i
    lim = rem < 2654 ? rem : 2654
    for _j in 0..lim {
      a += math.band(s.charCode(i), 255)
      b += a
      i += 1
    }
    a = a % 65521
    b = b % 65521
  }
  return math.bor(math.bshl(b, 16), a)
}

fn adler32_bytes_fn(bs: list, seed: int): int {
  a = math.band(seed, 65535)
  b = math.band(math.bshr(seed, 16), 65535)
  n = bs.len
  i = 0
  for _blk in 0..n {
    if i >= n { break }
    rem = n - i
    lim = rem < 2654 ? rem : 2654
    for _j in 0..lim {
      a += math.band(int(bs[i]), 255)
      b += a
      i += 1
    }
    a = a % 65521
    b = b % 65521
  }
  return math.bor(math.bshl(b, 16), a)
}

view adler32_str(s: str, seed: int = 1): int = adler32_str_fn(s, seed)
view adler32_bytes(bs: list, seed: int = 1): int = adler32_bytes_fn(bs, seed)

state ready {
  on digest(s: str) -> done(adler32_str_fn(s, 1))
}

final state done(checksum)
