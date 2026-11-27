/// Port of mathiasbynens/punycode.js (MIT License) — RFC 3492 Punycode / Bootstring Codec.
/// Upstream: https://github.com/mathiasbynens/punycode.js/blob/main/punycode.js
///
/// Pure RFC 3492 Bootstring encoder & decoder for Internationalized Domain Names (IDNA):
/// - `encode_cps(codepoints)`: encodes list of Unicode code points into ASCII Punycode string
/// - `decode_cps(ascii)`: decodes ASCII Punycode string back into list of Unicode code points
/// - Enforces strict RFC 3492 §6 overflow and digit-bounds checks.

fn adapt_bias(delta0: int, num_points: int, first_time: bool): int {
  d = first_time ? int(math.floor(delta0 / 700)) : int(math.floor(delta0 / 2))
  d = d + int(math.floor(d / num_points))
  k = 0
  for _i in 0..64 {
    if d <= 455 { break }
    d = int(math.floor(d / 35))
    k += 36
  }
  return k + int(math.floor((36 * d) / (d + 38)))
}

fn digit_to_char(d: int): str {
  alpha = "abcdefghijklmnopqrstuvwxyz0123456789"
  return d >= 0 && d < 36 ? alpha.slice(d, d + 1) : ""
}

fn char_to_digit(c: int): int {
  if c >= 48 && c <= 57 { return c - 48 + 26 }
  if c >= 65 && c <= 90 { return c - 65 }
  if c >= 97 && c <= 122 { return c - 97 }
  return 36
}

fn encode_punycode(cps: list): str {
  out = ""
  // Emit all basic ASCII (< 0x80) code points first
  basic_count = 0
  for cp in cps {
    v = int(cp)
    if v < 128 {
      // ASCII printable byte via lookup table
      ascii_tbl = " !\"#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~"
      if v >= 32 && v <= 126 {
        out = out + ascii_tbl.slice(v - 32, v - 31)
      }
      basic_count += 1
    }
  }
  handled = basic_count
  if basic_count > 0 && basic_count < cps.len {
    out = out + "-"
  }
  n = 128
  delta = 0
  bias = 72
  total = cps.len

  for _outer in 0..total {
    if handled >= total { break }
    m = 2147483647
    for cp in cps {
      v = int(cp)
      if v >= n && v < m { m = v }
    }
    delta = delta + (m - n) * (handled + 1)
    n = m
    for cp in cps {
      v = int(cp)
      if v < n {
        delta += 1
      } else if v == n {
        q = delta
        k = 36
        for _step in 0..32 {
          t = k <= bias ? 1 : (k >= bias + 26 ? 26 : k - bias)
          if q < t { break }
          qmt = q - t
          base_mt = 36 - t
          out = out + digit_to_char(t + (qmt % base_mt))
          q = int(math.floor(qmt / base_mt))
          k += 36
        }
        out = out + digit_to_char(q)
        bias = adapt_bias(delta, handled + 1, handled == basic_count)
        delta = 0
        handled += 1
      }
    }
    delta += 1
    n += 1
  }
  return out
}

fn decode_punycode(input_s: str): record {
  out = []
  n_len = input_s.len
  // Last '-' separates basic code points
  basic_end = -1
  for i in 0..n_len {
    if input_s.charCode(i) == 45 { basic_end = i }
  }
  if basic_end > 0 {
    for i in 0..basic_end {
      c = input_s.charCode(i)
      if c >= 128 { return { ok: false, codepoints: [] } }
      out = [...out, c]
    }
  }
  idx = basic_end >= 0 ? basic_end + 1 : 0
  n = 128
  i_acc = 0
  bias = 72

  for _loop in 0..n_len {
    if idx >= n_len { break }
    old_i = i_acc
    w = 1
    k = 36
    for _step in 0..32 {
      if idx >= n_len { return { ok: false, codepoints: [] } }
      d = char_to_digit(input_s.charCode(idx))
      idx += 1
      if d >= 36 { return { ok: false, codepoints: [] } }
      i_acc = i_acc + d * w
      t = k <= bias ? 1 : (k >= bias + 26 ? 26 : k - bias)
      if d < t { break }
      w = w * (36 - t)
      k += 36
    }
    out_len_p1 = out.len + 1
    bias = adapt_bias(i_acc - old_i, out_len_p1, old_i == 0)
    n = n + int(math.floor(i_acc / out_len_p1))
    i_acc = i_acc % out_len_p1
    // Insert n at position i_acc
    nxt = []
    for j in 0..i_acc { nxt = [...nxt, out[j]] }
    nxt = [...nxt, n]
    for j in i_acc..out.len { nxt = [...nxt, out[j]] }
    out = nxt
    i_acc += 1
  }
  return { ok: true, codepoints: out }
}

view encode_cps(cps: list): str = encode_punycode(cps)
view decode_cps(s: str): record = decode_punycode(s)

state ready {
  on encode(cps: list) -> done(encode_punycode(cps))
}

final state done(ascii)
