/// RFC 1035 DNS Wire Domain Name Label Encoder & Compression Pointer Decoder (MIT License).
/// Encodes hostnames (`api.statescript.dev`) to RFC 1035 length-prefixed wire byte lists
/// and decodes compressed DNS messages (`0xC0` pointers) with strict 16-hop anti-loop protection!

fn encode_dns_name(host: str): list {
  s = host.trim()
  if s == "" || s == "." { return [0] }
  if s.ends(".") { s = s.slice(0, s.len - 1) }
  labels = s.split(".")
  out = []
  for lbl in labels {
    if lbl.len == 0 || lbl.len > 63 { return [] }
    out = [...out, lbl.len]
    for i in 0..lbl.len {
      out = [...out, lbl.charCode(i)]
    }
  }
  out = [...out, 0]
  return out
}

fn decode_dns_name(bytes: list, offset: int): record {
  n = bytes.len
  pos = offset
  jumped = false
  next_pos = offset
  jumps = 0
  labels = []
  for _step in 0..128 {
    if pos < 0 || pos >= n { return { ok: false, name: "", next: offset } }
    len_b = bytes[pos]
    if len_b == 0 {
      if !jumped { next_pos = pos + 1 }
      return { ok: true, name: labels.join("."), next: next_pos }
    }
    // Compression pointer: top 2 bits == 11 (0xC0)
    if math.band(len_b, 192) == 192 {
      if pos + 1 >= n { return { ok: false, name: "", next: offset } }
      ptr = math.bor(math.bshl(math.band(len_b, 63), 8), bytes[pos + 1])
      if !jumped {
        next_pos = pos + 2
        jumped = true
      }
      jumps += 1
      if jumps > 16 || ptr >= n { return { ok: false, name: "", next: offset } }
      pos = ptr
      continue
    }
    if len_b > 63 || pos + 1 + len_b > n { return { ok: false, name: "", next: offset } }
    lbl = ""
    chars = " !\"#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~"
    for k in 0..len_b {
      ch = bytes[pos + 1 + k]
      if ch >= 32 && ch <= 126 {
        lbl = lbl + chars.slice(ch - 32, ch - 31)
      }
    }
    labels = [...labels, lbl]
    pos = pos + 1 + len_b
  }
  return { ok: false, name: "", next: offset }
}

view encode(host: str): list = encode_dns_name(host)
view decode(bytes: list, offset: int = 0): record = decode_dns_name(bytes, offset)

state ready {
  on encode(host: str) -> done(encode_dns_name(host))
}

final state done(wire)
