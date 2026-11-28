/// Hamming(7,4) + SECDED(8,4) Error-Correcting Code Codec (MIT License — R.W. Hamming 1950).
/// Idiomatic StateScript v0.5: packed `struct DecodeResult` & `struct DecodeByteResult`,
/// `u8` typed locals, and method bitwise ops `.shr`/`.band`/`.bor`/`.bxor`/`.shl`!

struct DecodeResult {
  ok: bool,
  data: u8,
  corrected: bool,
  double_error: bool,
  syndrome: u8
}

struct DecodeByteResult {
  ok: bool,
  byte: u8,
  corrected: bool
}

fn bit(v: u32, pos: u32): u32 {
  return v.shr(pos).band(1)
}

fn encode_nibble(d: u32): u32 {
  d1 = bit(d, 0)
  d2 = bit(d, 1)
  d3 = bit(d, 2)
  d4 = bit(d, 3)
  p1 = d1.bxor(d2).bxor(d4)
  p2 = d1.bxor(d3).bxor(d4)
  p3 = d2.bxor(d3).bxor(d4)
  cw = p1
    .bor(p2.shl(1))
    .bor(d1.shl(2))
    .bor(p3.shl(3))
    .bor(d2.shl(4))
    .bor(d3.shl(5))
    .bor(d4.shl(6))
  p0 = p1.bxor(p2).bxor(d1).bxor(p3).bxor(d2).bxor(d3).bxor(d4)
  return cw.bor(p0.shl(7))
}

fn decode_codeword(cw: u32): DecodeResult {
  p1 = bit(cw, 0)
  p2 = bit(cw, 1)
  d1 = bit(cw, 2)
  p3 = bit(cw, 3)
  d2 = bit(cw, 4)
  d3 = bit(cw, 5)
  d4 = bit(cw, 6)
  p0 = bit(cw, 7)
  s1 = p1.bxor(d1).bxor(d2).bxor(d4)
  s2 = p2.bxor(d1).bxor(d3).bxor(d4)
  s3 = p3.bxor(d2).bxor(d3).bxor(d4)
  syndrome = s1 + s2 * 2 + s3 * 4
  overall = p1.bxor(p2).bxor(d1).bxor(p3).bxor(d2).bxor(d3).bxor(d4).bxor(p0)
  fixed = cw
  corrected = false
  double_error = false
  if syndrome != 0 && overall == 0 {
    double_error = true
  } else if syndrome != 0 && overall == 1 {
    fixed = cw.bxor(u32(1).shl(syndrome - 1))
    corrected = true
  } else if syndrome == 0 && overall == 1 {
    fixed = cw.bxor(0x80)
    corrected = true
  }
  data = bit(fixed, 2) + bit(fixed, 4) * 2 + bit(fixed, 5) * 4 + bit(fixed, 6) * 8
  return DecodeResult { ok: !double_error, data, corrected, double_error, syndrome }
}

fn encode_byte(b: u32): u8[] {
  out = u8[2]
  out[0] = encode_nibble(b.band(0x0F))
  out[1] = encode_nibble(b.shr(4).band(0x0F))
  return out
}

fn decode_byte(lo_cw: u32, hi_cw: u32): DecodeByteResult {
  r0 = decode_codeword(lo_cw)
  r1 = decode_codeword(hi_cw)
  return DecodeByteResult {
    ok: r0.ok && r1.ok,
    byte: r0.data + r1.data * 16,
    corrected: r0.corrected || r1.corrected
  }
}

view encode(nibble: u32): u32 = encode_nibble(nibble)
view decode(cw: u32): DecodeResult = decode_codeword(cw)
view encode_u8(b: u32): u8[] = encode_byte(b)
view decode_u8(lo_cw: u32, hi_cw: u32): DecodeByteResult = decode_byte(lo_cw, hi_cw)

state ready {
  on encode(nibble: u32) -> done(encode_nibble(nibble))
}

final state done(codeword)
