/// Port of ulid/javascript (MIT License) — Crockford Base32 Monotonic ULID Codec & Generator.
/// Upstream: https://github.com/ulid/javascript/blob/master/lib/index.ts
///
/// Durable monotonic ULID statechart & codec:
/// - `encode_time(ms)`: encodes 48-bit millisecond timestamp into 10 Crockford Base32 chars
/// - `decode_time(ulid)`: decodes 26-char ULID timestamp, validating length, Crockford alphabet & 48-bit bound
/// - `increment_base32(rand16)`: carries across 16 Crockford digits for strict same-millisecond monotonicity
/// - Formal invariant `last_time >= 0 && generated >= 0`.

var last_time = 0
var last_rand = "0000000000000000"
var generated = 0

invariant last_time >= 0
invariant generated >= 0

fn crockford_val(c: int): int {
  if c >= 48 && c <= 57 { return c - 48 }
  u = c >= 97 && c <= 122 ? c - 32 : c
  if u == 79 { return 0 }
  if u == 73 || u == 76 { return 1 }
  if u >= 65 && u <= 72 { return u - 55 }
  if u >= 74 && u <= 75 { return u - 56 }
  if u >= 77 && u <= 78 { return u - 57 }
  if u >= 80 && u <= 84 { return u - 58 }
  if u >= 86 && u <= 90 { return u - 59 }
  return -1
}

fn encode_time_str(ts: int): str {
  alpha = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
  if ts < 0 || ts > 281474976710655 { return "" }
  t = ts
  out = ""
  for _i in 0..10 {
    rem = t % 32
    out = alpha.slice(rem, rem + 1) + out
    t = int(math.floor(t / 32))
  }
  return out
}

fn decode_time_val(id: str): record {
  if id.len != 26 { return { ok: false, time: -1, error: "malformed ulid length" } }
  if id.charCode(0) > 55 { return { ok: false, time: -1, error: "timestamp overflow" } }
  t = 0
  for i in 0..10 {
    v = crockford_val(id.charCode(i))
    if v < 0 { return { ok: false, time: -1, error: "invalid crockford char" } }
    t = t * 32 + v
  }
  if t > 281474976710655 { return { ok: false, time: -1, error: "timestamp overflow" } }
  return { ok: true, time: t }
}

fn increment_rand(r: str): str {
  alpha = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
  idx = r.len - 1
  for _k in 0..r.len {
    if idx < 0 { break }
    v = crockford_val(r.charCode(idx))
    if v < 0 { return "" }
    if v < 31 {
      return r.slice(0, idx) + alpha.slice(v + 1, v + 2) + r.slice(idx + 1)
    }
    r = r.slice(0, idx) + "0" + r.slice(idx + 1)
    idx -= 1
  }
  return ""
}

state ready {
  on next(now_ms: int, seed_rand: str) {
    if now_ms <= last_time && generated > 0 {
      nxt = increment_rand(last_rand)
      if nxt == "" {
        emit overflow()
      } else {
        last_rand = nxt
        generated += 1
        emit ulid(encode_time_str(last_time) + last_rand)
      }
    } else {
      last_time = now_ms >= 0 ? now_ms : 0
      last_rand = seed_rand.len == 16 ? seed_rand : "0000000000000000"
      generated += 1
      emit ulid(encode_time_str(last_time) + last_rand)
    }
  }
}

view encode_time(ms: int): str = encode_time_str(ms)
view decode_time(id: str): record = decode_time_val(id)
view inc_rand(r: str): str = increment_rand(r)
view stats: record = { last_time: last_time, generated: generated }
