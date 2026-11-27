/// Port of chrisdickinson/varint (MIT License) — Unsigned & ZigZag Signed LEB128 Varint Codec.
/// Upstream: https://github.com/chrisdickinson/varint/blob/master/encode.js
///
/// Protocol Buffers / WebAssembly LEB128 variable-length integer codec:
/// - `encode(n)`: encodes non-negative integer (up to 53-bit safe int) to LEB128 byte list
/// - `decode(bytes, offset)`: decodes `{ ok, value, bytes }` with max-8-byte DoS guard
/// - `encode_signed(n)` / `decode_signed(bytes, offset)`: Protobuf ZigZag sint encoding.

fn encode_uvarint(n: int): list {
  if n < 0 { return [] }
  if n < 128 { return [n] }
  out = []
  v = n
  for _k in 0..10 {
    if v < 128 {
      out = [...out, v]
      break
    }
    lo = math.bor(math.band(v, 127), 128)
    out = [...out, lo]
    v = int(math.floor(v / 128))
  }
  return out
}

fn decode_uvarint(bs: list, offset: int): record {
  n = bs.len
  pos = offset
  res = 0
  mult = 1
  for step in 0..8 {
    if pos >= n { return { ok: false, value: 0, bytes: 0, error: "truncated varint" } }
    b = int(bs[pos])
    pos += 1
    res = res + math.band(b, 127) * mult
    if math.band(b, 128) == 0 {
      return { ok: true, value: res, bytes: step + 1 }
    }
    mult = mult * 128
  }
  return { ok: false, value: 0, bytes: 0, error: "varint exceeds 8 bytes" }
}

fn zigzag_encode(n: int): list {
  zz = n >= 0 ? n * 2 : (-n) * 2 - 1
  return encode_uvarint(zz)
}

fn zigzag_decode(bs: list, offset: int): record {
  r = decode_uvarint(bs, offset)
  if !r.ok { return r }
  u = int(r.value)
  half = int(math.floor(u / 2))
  val = (u % 2) == 0 ? half : -(half + 1)
  return { ok: true, value: val, bytes: r.bytes }
}

view encode(n: int): list = encode_uvarint(n)
view decode(bs: list, offset: int = 0): record = decode_uvarint(bs, offset)
view encode_signed(n: int): list = zigzag_encode(n)
view decode_signed(bs: list, offset: int = 0): record = zigzag_decode(bs, offset)

state ready {
  on roundtrip(n: int) -> done(decode_uvarint(encode_uvarint(n), 0))
}

final state done(decoded)
