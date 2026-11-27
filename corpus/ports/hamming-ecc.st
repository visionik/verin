/// Hamming(7,4) + SECDED(8,4) Error-Correcting Code Codec (MIT License — R.W. Hamming 1950).
/// Encodes 4-bit data nibbles into 8-bit SECDED codewords (1-bit auto-correction + 2-bit detection)
/// using pure bitwise ALU ops (`math.bxor`, `math.band`, `math.bshl`, `math.bshr`).

fn bit(v: int, pos: int): int {
  return math.band(math.bshr(v, pos), 1)
}

fn encode_nibble(d: int): int {
  d1 = bit(d, 0)
  d2 = bit(d, 1)
  d3 = bit(d, 2)
  d4 = bit(d, 3)
  p1 = math.bxor(math.bxor(d1, d2), d4)
  p2 = math.bxor(math.bxor(d1, d3), d4)
  p3 = math.bxor(math.bxor(d2, d3), d4)
  cw = math.bor(
    math.bor(p1, math.bshl(p2, 1)),
    math.bor(math.bshl(d1, 2), math.bshl(p3, 3))
  )
  cw = math.bor(
    cw,
    math.bor(math.bshl(d2, 4), math.bor(math.bshl(d3, 5), math.bshl(d4, 6)))
  )
  // Overall even parity bit at bit 7 (SECDED)
  p0 = math.bxor(math.bxor(math.bxor(p1, p2), math.bxor(d1, p3)), math.bxor(math.bxor(d2, d3), d4))
  return math.bor(cw, math.bshl(p0, 7))
}

fn decode_codeword(cw: int): record {
  p1 = bit(cw, 0)
  p2 = bit(cw, 1)
  d1 = bit(cw, 2)
  p3 = bit(cw, 3)
  d2 = bit(cw, 4)
  d3 = bit(cw, 5)
  d4 = bit(cw, 6)
  p0 = bit(cw, 7)
  s1 = math.bxor(math.bxor(p1, d1), math.bxor(d2, d4))
  s2 = math.bxor(math.bxor(p2, d1), math.bxor(d3, d4))
  s3 = math.bxor(math.bxor(p3, d2), math.bxor(d3, d4))
  syndrome = s1 + s2 * 2 + s3 * 4
  overall = math.bxor(math.bxor(math.bxor(p1, p2), math.bxor(d1, p3)), math.bxor(math.bxor(d2, d3), math.bxor(d4, p0)))
  fixed = cw
  corrected = false
  double_error = false
  if syndrome != 0 && overall == 0 {
    double_error = true
  } else if syndrome != 0 && overall == 1 {
    fixed = math.bxor(cw, math.bshl(1, syndrome - 1))
    corrected = true
  } else if syndrome == 0 && overall == 1 {
    fixed = math.bxor(cw, 128)
    corrected = true
  }
  out = bit(fixed, 2) + bit(fixed, 4) * 2 + bit(fixed, 5) * 4 + bit(fixed, 6) * 8
  return { ok: !double_error, data: out, corrected: corrected, double_error: double_error, syndrome: syndrome }
}

fn encode_byte(b: int): list {
  return [encode_nibble(math.band(b, 15)), encode_nibble(math.band(math.bshr(b, 4), 15))]
}

fn decode_byte(lo_cw: int, hi_cw: int): record {
  r0 = decode_codeword(lo_cw)
  r1 = decode_codeword(hi_cw)
  return {
    ok: r0.ok && r1.ok,
    byte: r0.data + r1.data * 16,
    corrected: r0.corrected || r1.corrected
  }
}

view encode(nibble: int): int = encode_nibble(nibble)
view decode(cw: int): record = decode_codeword(cw)
view encode_u8(b: int): list = encode_byte(b)
view decode_u8(lo_cw: int, hi_cw: int): record = decode_byte(lo_cw, hi_cw)

state ready {
  on encode(nibble: int) -> done(encode_nibble(nibble))
}

final state done(codeword)
