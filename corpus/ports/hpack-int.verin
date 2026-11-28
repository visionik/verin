/// RFC 7541 §5.1 HTTP/2 HPACK Prefix Integer Codec (MIT License).
/// Encodes and decodes arbitrary N-bit prefixed integers (1 <= N <= 8) used in HTTP/2 HPACK
/// and HTTP/3 QPACK header compression, with strict overflow & truncation protection.

fn encode_int(val: int, prefix_bits: int, prefix_mask: int): list {
  max_prefix = math.bshl(1, prefix_bits) - 1
  if val < max_prefix {
    return [math.bor(prefix_mask, val)]
  }
  out = [math.bor(prefix_mask, max_prefix)]
  rem = val - max_prefix
  for _k in 0..10 {
    if rem < 128 { break }
    out = [...out, math.bor(math.band(rem, 127), 128)]
    rem = int(math.floor(rem / 128))
  }
  out = [...out, rem]
  return out
}

fn decode_int(bytes: list, offset: int, prefix_bits: int): record {
  if offset < 0 || offset >= bytes.len { return { ok: false, value: 0, next: offset } }
  max_prefix = math.bshl(1, prefix_bits) - 1
  first = math.band(bytes[offset], max_prefix)
  if first < max_prefix {
    return { ok: true, value: first, next: offset + 1 }
  }
  val = max_prefix
  shift = 0
  pos = offset + 1
  for _k in 0..8 {
    if pos >= bytes.len { return { ok: false, value: 0, next: pos } }
    b = bytes[pos]
    pos += 1
    val = val + math.band(b, 127) * math.pow(2, shift)
    shift += 7
    if math.band(b, 128) == 0 {
      return { ok: true, value: int(val), next: pos }
    }
  }
  return { ok: false, value: 0, next: pos }
}

view encode(val: int, prefix_bits: int = 5, prefix_mask: int = 0): list = encode_int(val, prefix_bits, prefix_mask)
view decode(bytes: list, offset: int = 0, prefix_bits: int = 5): record = decode_int(bytes, offset, prefix_bits)

state ready {
  on encode(val: int, prefix_bits: int, prefix_mask: int) -> done(encode_int(val, prefix_bits, prefix_mask))
}

final state done(bytes)
