/// RFC 1035 DNS Wire Domain Name Label Encoder & Compression Pointer Decoder (MIT License).
/// Idiomatic StateScript v0.5: `bytes.builder()`, `str.builder()`, packed `struct DnsDecoded`,
/// lazy `for lbl in s.split(".")`, and `repeat until limit 128`!

struct DnsDecoded {
  ok: bool,
  name: str,
  next: i32
}

fn encode_dns_name(host: str): bytes {
  s = host.trim()
  if s == "" || s == "." { return u8[1] }
  stripped = s.strip.suffix(".")
  if stripped != null { s = stripped }
  bb = bytes.builder(cap: s.len + 2)
  for lbl in s.split(".") {
    if lbl.len == 0 || lbl.len > 63 { return u8[](cap: 0) }
    bb.push.byte(lbl.len)
    for i in 0..lbl.len {
      bb.push.byte(lbl.byte(i))
    }
  }
  bb.push.byte(0)
  return bb.bytes()
}

fn decode_dns_name(wire: list, offset: i32): DnsDecoded {
  n = wire.len
  pos = offset
  jumped = false
  next_pos = offset
  jumps = 0
  name_b = str.builder(cap: 64)
  first = true
  repeat until false limit 128 {
    if pos < 0 || pos >= n { return DnsDecoded { ok: false, name: "", next: offset } }
    len_b = wire[pos]
    if len_b == 0 {
      if !jumped { next_pos = pos + 1 }
      return DnsDecoded { ok: true, name: name_b.str(), next: next_pos }
    }
    // Compression pointer: top 2 bits == 11 (0xC0)
    if len_b.band(0xC0) == 0xC0 {
      if pos + 1 >= n { return DnsDecoded { ok: false, name: "", next: offset } }
      ptr = len_b.band(0x3F).shl(8).bor(wire[pos + 1])
      if !jumped {
        next_pos = pos + 2
        jumped = true
      }
      jumps += 1
      if jumps > 16 || ptr >= n { return DnsDecoded { ok: false, name: "", next: offset } }
      pos = ptr
      continue
    }
    if len_b > 63 || pos + 1 + len_b > n { return DnsDecoded { ok: false, name: "", next: offset } }
    if !first { name_b.push.byte(b'.') }
    first = false
    for k in 0..len_b {
      ch = wire[pos + 1 + k]
      if ch >= 32 && ch <= 126 {
        name_b.push.byte(ch)
      }
    }
    pos = pos + 1 + len_b
  }
  return DnsDecoded { ok: false, name: "", next: offset }
}

view encode(host: str): bytes = encode_dns_name(host)
view decode(wire: list, offset: i32 = 0): DnsDecoded = decode_dns_name(wire, offset)

state ready {
  on encode(host: str) -> done(encode_dns_name(host))
}

final state done(wire)
