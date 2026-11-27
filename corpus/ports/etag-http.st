/// Port of `etag` (MIT License — jshttp/etag, Express/Connect HTTP ETag generator).
/// Idiomatic StateScript v0.5: flat `u8[total]` / `u32[80]` typed arrays, `str.builder()`,
/// `0x` hex constants, and piped `.rotl`/`.wrap.add`/`.band`/`.bor`/`.bxor`!

fn hex_str(n: i64): str {
  b = str.builder(cap: 16)
  b.push.hex(n)
  return b.str()
}

fn b64_20bytes(h0: u32, h1: u32, h2: u32, h3: u32, h4: u32): str {
  alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
  bb = bytes.builder(cap: 20)
  bb.push.u32be(h0)
  bb.push.u32be(h1)
  bb.push.u32be(h2)
  bb.push.u32be(h3)
  bb.push.u32be(h4)
  raw = bb.bytes()
  out = str.builder(cap: 28)
  i = 0
  for _g in 0..7 {
    b0 = raw[i]
    b1 = i + 1 < 20 ? raw[i + 1] : 0
    b2 = i + 2 < 20 ? raw[i + 2] : 0
    out.push.byte(alpha.byte(b0.shr(2)))
    out.push.byte(alpha.byte(b0.band(3).shl(4).bor(b1.shr(4))))
    if i + 1 < 20 { out.push.byte(alpha.byte(b1.band(15).shl(2).bor(b2.shr(6)))) }
    if i + 2 < 20 { out.push.byte(alpha.byte(b2.band(63))) }
    i += 3
  }
  return out.str()[0..27]
}

fn sha1_b64_27(s: str): str {
  n = s.len
  pad_zeros = (55 - (n % 64) + 64) % 64
  total = n + 1 + pad_zeros + 8
  buf = u8[total]
  for i in 0..n { buf[i] = s.byte(i) }
  buf[n] = 0x80
  bit_len = n * 8
  hi = int(math.floor(bit_len / 4_294_967_296))
  lo = bit_len % 4_294_967_296
  p_len = total - 8
  buf[p_len]     = hi.shr(24).band(0xFF)
  buf[p_len + 1] = hi.shr(16).band(0xFF)
  buf[p_len + 2] = hi.shr(8).band(0xFF)
  buf[p_len + 3] = hi.band(0xFF)
  buf[p_len + 4] = lo.shr(24).band(0xFF)
  buf[p_len + 5] = lo.shr(16).band(0xFF)
  buf[p_len + 6] = lo.shr(8).band(0xFF)
  buf[p_len + 7] = lo.band(0xFF)

  h0: u32 = 0x6745_2301
  h1: u32 = 0xEFCD_AB89
  h2: u32 = 0x98BA_DCFE
  h3: u32 = 0x1032_5476
  h4: u32 = 0xC3D2_E1F0
  w = u32[80]
  blocks = int(total / 64)
  for blk in 0..blocks {
    base = blk * 64
    for t in 0..16 {
      w[t] = buf.u32be(base + t * 4)
    }
    for t in 16..80 {
      w[t] = w[t - 3].bxor(w[t - 8]).bxor(w[t - 14]).bxor(w[t - 16]).rotl(1)
    }
    a = h0
    b = h1
    c = h2
    d = h3
    e = h4
    for t in 0..80 {
      f: u32 = 0
      k: u32 = 0
      if t < 20 {
        f = b.band(c).bor(b.bnot().band(d))
        k = 0x5A82_7999
      } else if t < 40 {
        f = b.bxor(c).bxor(d)
        k = 0x6ED9_EBA1
      } else if t < 60 {
        f = b.band(c).bor(b.band(d)).bor(c.band(d))
        k = 0x8F1B_BCDC
      } else {
        f = b.bxor(c).bxor(d)
        k = 0xCA62_C1D6
      }
      tmp = a.rotl(5).wrap.add(f).wrap.add(e).wrap.add(k).wrap.add(w[t])
      e = d
      d = c
      c = b.rotl(30)
      b = a
      a = tmp
    }
    h0 = h0.wrap.add(a)
    h1 = h1.wrap.add(b)
    h2 = h2.wrap.add(c)
    h3 = h3.wrap.add(d)
    h4 = h4.wrap.add(e)
  }
  return b64_20bytes(h0, h1, h2, h3, h4)
}

fn generate_etag(entity: str, weak: bool): str {
  tag = entity.len == 0 ? "\"0-2jmj7l5rSw0yVb/vlWAYkK/YBwk\"" : ("\"" + hex_str(entity.len) + "-" + sha1_b64_27(entity) + "\"")
  return weak ? ("W/" + tag) : tag
}

fn generate_stat_etag(size: i64, mtime_ms: i64, weak: bool): str {
  tag = "\"" + hex_str(size) + "-" + hex_str(mtime_ms) + "\""
  return weak ? ("W/" + tag) : tag
}

view etag(entity: str, weak: bool = false): str = generate_etag(entity, weak)
view stat_etag(size: i64, mtime_ms: i64, weak: bool = true): str = generate_stat_etag(size, mtime_ms, weak)

state ready {
  on tag(entity: str, weak: bool) -> done(generate_etag(entity, weak))
}

final state done(value)
