/// Port of SheetJS/js-crc32 (Apache-2.0 License) — IEEE 802.3 CRC-32 Checksum.
/// Upstream: https://github.com/SheetJS/sheetjs/blob/master/packages/crc-32/crc32.js
///
/// Half-byte (4-bit nibble) lookup CRC-32 using hardware bitwise intrinsics:
/// - `crc32_str(s, seed)`: computes unsigned 32-bit IEEE 802.3 CRC-32 over ASCII/UTF-8 bytes
/// - `crc32_bytes(bs, seed)`: computes unsigned 32-bit CRC-32 over byte lists (supports streaming seed chaining)
/// - `crc32_hex(s)`: returns zero-padded 8-char lowercase hex digest.

fn nibble_lut(n: int): int {
  return match n {
    0  => 0
    1  => 498536548
    2  => 997073096
    3  => 651767980
    4  => 1994146192
    5  => 1802195444
    6  => 1303535960
    7  => 1342533948
    8  => 3988292384
    9  => 4027552580
    10 => 3604390888
    11 => 3412177804
    12 => 2607071920
    13 => 2262029012
    14 => 2685067896
    _  => 3183342108
  }
}

fn crc32_step_byte(crc: int, b: int): int {
  c1 = math.bxor(crc, b)
  c2 = math.bxor(math.bshr(c1, 4), nibble_lut(math.band(c1, 15)))
  return math.bxor(math.bshr(c2, 4), nibble_lut(math.band(c2, 15)))
}

fn crc32_str_fn(s: str, seed: int): int {
  c = math.bxor(seed, 4294967295)
  n = s.len
  for i in 0..n {
    c = crc32_step_byte(c, math.band(s.charCode(i), 255))
  }
  return math.bxor(c, 4294967295)
}

fn crc32_bytes_fn(bs: list, seed: int): int {
  c = math.bxor(seed, 4294967295)
  for b in bs {
    c = crc32_step_byte(c, math.band(int(b), 255))
  }
  return math.bxor(c, 4294967295)
}

fn to_hex8(v: int): str {
  hx = "0123456789abcdef"
  out = ""
  sh = 28
  for _i in 0..8 {
    d = math.band(math.bshr(v, sh), 15)
    out = out + hx.slice(d, d + 1)
    sh -= 4
  }
  return out
}

view crc32_str(s: str, seed: int = 0): int = crc32_str_fn(s, seed)
view crc32_bytes(bs: list, seed: int = 0): int = crc32_bytes_fn(bs, seed)
view crc32_hex(s: str): str = to_hex8(crc32_str_fn(s, 0))

state ready {
  on digest(s: str) -> done(crc32_str_fn(s, 0))
}

final state done(checksum)
