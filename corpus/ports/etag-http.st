/// Port of `etag` (MIT License — jshttp/etag, Express/Connect HTTP ETag generator).
/// Exact RFC 7232 strong & weak ETag generator matching `jshttp/etag@1.8.1` byte-for-byte!
/// Uses Wave 9 hardware `math.rotl` + `math.uadd` for pure-StateScript SHA-1 + Base64(20B) -> 27 chars.

fn hex_str(n: int): str {
  if n == 0 { return "0" }
  digits = "0123456789abcdef"
  out = ""
  v = n
  for _k in 0..16 {
    if v <= 0 { break }
    r = v % 16
    out = digits.slice(r, r + 1) + out
    v = int(math.floor(v / 16))
  }
  return out
}

fn b64_20bytes(h0: int, h1: int, h2: int, h3: int, h4: int): str {
  alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
  ws = [h0, h1, h2, h3, h4]
  bytes = []
  for w in ws {
    bytes = [...bytes, math.band(math.bshr(w, 24), 255)]
    bytes = [...bytes, math.band(math.bshr(w, 16), 255)]
    bytes = [...bytes, math.band(math.bshr(w, 8), 255)]
    bytes = [...bytes, math.band(w, 255)]
  }
  out = ""
  i = 0
  for _g in 0..7 {
    b0 = bytes[i]
    b1 = i + 1 < 20 ? bytes[i + 1] : 0
    b2 = i + 2 < 20 ? bytes[i + 2] : 0
    c0 = math.bshr(b0, 2)
    c1 = math.bor(math.bshl(math.band(b0, 3), 4), math.bshr(b1, 4))
    c2 = math.bor(math.bshl(math.band(b1, 15), 2), math.bshr(b2, 6))
    c3 = math.band(b2, 63)
    out = out + alpha.slice(c0, c0 + 1) + alpha.slice(c1, c1 + 1)
    if i + 1 < 20 { out = out + alpha.slice(c2, c2 + 1) }
    if i + 2 < 20 { out = out + alpha.slice(c3, c3 + 1) }
    i += 3
  }
  return out.slice(0, 27)
}

fn sha1_b64_27(s: str): str {
  n = s.len
  // Build padded byte array (multiple of 64 bytes)
  pad_zeros = (55 - (n % 64) + 64) % 64
  total = n + 1 + pad_zeros + 8
  buf = []
  for i in 0..n { buf = [...buf, s.charCode(i)] }
  buf = [...buf, 128]
  for _z in 0..pad_zeros { buf = [...buf, 0] }
  bit_len = n * 8
  hi = int(math.floor(bit_len / 4294967296))
  lo = bit_len % 4294967296
  buf = [...buf, math.band(math.bshr(hi, 24), 255)]
  buf = [...buf, math.band(math.bshr(hi, 16), 255)]
  buf = [...buf, math.band(math.bshr(hi, 8), 255)]
  buf = [...buf, math.band(hi, 255)]
  buf = [...buf, math.band(math.bshr(lo, 24), 255)]
  buf = [...buf, math.band(math.bshr(lo, 16), 255)]
  buf = [...buf, math.band(math.bshr(lo, 8), 255)]
  buf = [...buf, math.band(lo, 255)]
  h0 = 1732584193
  h1 = 4023233417
  h2 = 2562383102
  h3 = 271733878
  h4 = 3285377520
  blocks = int(total / 64)
  for blk in 0..blocks {
    base = blk * 64
    w = []
    for t in 0..16 {
      p = base + t * 4
      word = math.bor(
        math.bor(math.bshl(buf[p], 24), math.bshl(buf[p + 1], 16)),
        math.bor(math.bshl(buf[p + 2], 8), buf[p + 3])
      )
      w = [...w, word]
    }
    for t in 16..80 {
      x = math.bxor(math.bxor(w[t - 3], w[t - 8]), math.bxor(w[t - 14], w[t - 16]))
      w = [...w, math.rotl(x, 1)]
    }
    a = h0
    b = h1
    c = h2
    d = h3
    e = h4
    for t in 0..80 {
      f = 0
      k = 0
      if t < 20 {
        f = math.bor(math.band(b, c), math.band(math.bxor(b, 4294967295), d))
        k = 1518500249
      } else if t < 40 {
        f = math.bxor(math.bxor(b, c), d)
        k = 1859775393
      } else if t < 60 {
        f = math.bor(math.bor(math.band(b, c), math.band(b, d)), math.band(c, d))
        k = 2400959708
      } else {
        f = math.bxor(math.bxor(b, c), d)
        k = 3395469782
      }
      tmp = math.uadd(math.uadd(math.uadd(math.rotl(a, 5), f), math.uadd(e, k)), w[t])
      e = d
      d = c
      c = math.rotl(b, 30)
      b = a
      a = tmp
    }
    h0 = math.uadd(h0, a)
    h1 = math.uadd(h1, b)
    h2 = math.uadd(h2, c)
    h3 = math.uadd(h3, d)
    h4 = math.uadd(h4, e)
  }
  return b64_20bytes(h0, h1, h2, h3, h4)
}

fn generate_etag(entity: str, weak: bool): str {
  tag = ""
  if entity.len == 0 {
    tag = "\"0-2jmj7l5rSw0yVb/vlWAYkK/YBwk\""
  } else {
    tag = "\"" + hex_str(entity.len) + "-" + sha1_b64_27(entity) + "\""
  }
  return weak ? ("W/" + tag) : tag
}

fn generate_stat_etag(size: int, mtime_ms: int, weak: bool): str {
  tag = "\"" + hex_str(size) + "-" + hex_str(mtime_ms) + "\""
  return weak ? ("W/" + tag) : tag
}

view etag(entity: str, weak: bool = false): str = generate_etag(entity, weak)
view stat_etag(size: int, mtime_ms: int, weak: bool = true): str = generate_stat_etag(size, mtime_ms, weak)

state ready {
  on tag(entity: str, weak: bool) -> done(generate_etag(entity, weak))
}

final state done(value)
