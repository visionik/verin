/// Port of SheetJS/js-crc32 (Apache-2.0 License) — IEEE 802.3 CRC-32 Checksum (v0.6 S2).
/// Upstream: https://github.com/SheetJS/sheetjs/blob/master/packages/crc-32/crc32.js
///
/// Uses StateScript's native slice-by-4 hardware-accelerated `bytes.crc32()` primitive
/// for zero-seed digests, with full streaming seed chaining fallback.

fn crc32_seeded(bs: bytes, seed: u32): u32 {
  if seed == 0 { return u32(bs.crc32()) }
  c: u32 = seed.bxor(0xFFFF_FFFF)
  for i in 0..bs.len {
    c = c.bxor(bs[i])
    for _b in 0..8 {
      c = c.band(1) != 0 ? c.shr(1).bxor(0xEDB8_8320) : c.shr(1)
    }
  }
  return c.bxor(0xFFFF_FFFF)
}

fn crc32_str_fn(s: str, seed: int): int {
  if seed == 0 { return int(s.crc32()) }
  return int(crc32_seeded(bytes(s), u32(seed)))
}

fn crc32_bytes_fn(bs: list, seed: int): int {
  buf = u8[bs.len]
  for i in 0..bs.len { buf[i] = u8(int(bs[i])) }
  return int(crc32_seeded(buf, u32(seed)))
}

fn to_hex8(v: u32): str {
  hx = "0123456789abcdef"
  out = str.builder(cap: 8)
  for i in 0..8 {
    d = i32(v.shr(28 - i * 4).band(15))
    out.push.byte(hx.byte(d))
  }
  return out.str()
}

view crc32_str(s: str, seed: int = 0): int = crc32_str_fn(s, seed)
view crc32_bytes(bs: list, seed: int = 0): int = crc32_bytes_fn(bs, seed)
view crc32_hex(s: str): str = to_hex8(u32(s.crc32()))

state ready {
  on digest(s: str) -> done(int(s.crc32()))
}

final state done(checksum)
