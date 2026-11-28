/// Port of mathiasbynens/utf8.js (MIT License) — Strict RFC 3629 UTF-8 Encoder & Validator.
/// Upstream: https://github.com/mathiasbynens/utf8.js/blob/master/utf8.js
///
/// Strict RFC 3629 UTF-8 codepoint <-> byte-sequence codec:
/// - `encode_cps(codepoints)`: encodes Unicode scalar values to UTF-8 bytes, rejecting surrogates (U+D800..U+DFFF) & > U+10FFFF
/// - `decode_bytes(bytes)`: decodes UTF-8 bytes to Unicode scalar values, rejecting overlong encodings, surrogates, and truncated sequences.

fn encode_utf8(cps: list): record {
  out = []
  for item in cps {
    cp = int(item)
    if cp < 0 || cp > 1114111 || (cp >= 55296 && cp <= 57343) {
      return { ok: false, bytes: [], error: "invalid scalar value" }
    }
    if cp < 128 {
      out = [...out, cp]
    } else if cp < 2048 {
      b1 = math.bor(192, math.band(math.bshr(cp, 6), 31))
      b2 = math.bor(128, math.band(cp, 63))
      out = [...out, b1, b2]
    } else if cp < 65536 {
      b1 = math.bor(224, math.band(math.bshr(cp, 12), 15))
      b2 = math.bor(128, math.band(math.bshr(cp, 6), 63))
      b3 = math.bor(128, math.band(cp, 63))
      out = [...out, b1, b2, b3]
    } else {
      b1 = math.bor(240, math.band(math.bshr(cp, 18), 7))
      b2 = math.bor(128, math.band(math.bshr(cp, 12), 63))
      b3 = math.bor(128, math.band(math.bshr(cp, 6), 63))
      b4 = math.bor(128, math.band(cp, 63))
      out = [...out, b1, b2, b3, b4]
    }
  }
  return { ok: true, bytes: out }
}

fn decode_utf8(bs: list): record {
  out = []
  n = bs.len
  i = 0
  for _k in 0..n {
    if i >= n { break }
    b1 = int(bs[i])
    i += 1
    if b1 < 0 || b1 > 255 { return { ok: false, codepoints: [], error: "byte out of range" } }
    if math.band(b1, 128) == 0 {
      out = [...out, b1]
    } else if math.band(b1, 224) == 192 {
      if i >= n { return { ok: false, codepoints: [], error: "truncated 2-byte seq" } }
      b2 = int(bs[i])
      i += 1
      if math.band(b2, 192) != 128 { return { ok: false, codepoints: [], error: "bad continuation" } }
      cp = math.bor(math.bshl(math.band(b1, 31), 6), math.band(b2, 63))
      if cp < 128 { return { ok: false, codepoints: [], error: "overlong 2-byte seq" } }
      out = [...out, cp]
    } else if math.band(b1, 240) == 224 {
      if i + 1 >= n { return { ok: false, codepoints: [], error: "truncated 3-byte seq" } }
      b2 = int(bs[i])
      b3 = int(bs[i + 1])
      i += 2
      if math.band(b2, 192) != 128 || math.band(b3, 192) != 128 { return { ok: false, codepoints: [], error: "bad continuation" } }
      cp = math.bor(math.bor(math.bshl(math.band(b1, 15), 12), math.bshl(math.band(b2, 63), 6)), math.band(b3, 63))
      if cp < 2048 || (cp >= 55296 && cp <= 57343) { return { ok: false, codepoints: [], error: "overlong or surrogate" } }
      out = [...out, cp]
    } else if math.band(b1, 248) == 240 {
      if i + 2 >= n { return { ok: false, codepoints: [], error: "truncated 4-byte seq" } }
      b2 = int(bs[i])
      b3 = int(bs[i + 1])
      b4 = int(bs[i + 2])
      i += 3
      if math.band(b2, 192) != 128 || math.band(b3, 192) != 128 || math.band(b4, 192) != 128 { return { ok: false, codepoints: [], error: "bad continuation" } }
      cp = math.bor(math.bor(math.bshl(math.band(b1, 7), 18), math.bshl(math.band(b2, 63), 12)), math.bor(math.bshl(math.band(b3, 63), 6), math.band(b4, 63)))
      if cp < 65536 || cp > 1114111 { return { ok: false, codepoints: [], error: "overlong or > U+10FFFF" } }
      out = [...out, cp]
    } else {
      return { ok: false, codepoints: [], error: "invalid leading byte" }
    }
  }
  return { ok: true, codepoints: out }
}

view encode_cps(cps: list): record = encode_utf8(cps)
view decode_bytes(bs: list): record = decode_utf8(bs)

state ready {
  on decode(bs: list) -> done(decode_utf8(bs))
}

final state done(result)
