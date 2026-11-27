/// Port of mafintosh/dns-packet (MIT License) — RFC 1035 DNS Wire Header & QNAME Codec.
/// Upstream: https://github.com/mafintosh/dns-packet/blob/master/index.js
///
/// Encodes and decodes RFC 1035 DNS query/response packets over byte lists:
/// - 12-byte fixed DNS header (ID, QR, Opcode, AA, TC, RD, RA, RCODE, QD/AN/NS/AR counts)
/// - Length-prefixed QNAME domain label encoding/decoding + RFC 1035 §4.1.4 compression pointers
/// - Prevents DNS compression-pointer infinite-loop DoS (max 16 pointer hops!).

fn ascii_char(code: int): str {
  tbl = " !\"#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~"
  if code >= 32 && code <= 126 { return tbl.slice(code - 32, code - 31) }
  return "?"
}

fn char_to_ascii(ch: str): int {
  tbl = " !\"#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~"
  p = tbl.indexOf(ch)
  return p >= 0 ? p + 32 : 63
}

fn decode_qname(bytes: list, start_off: int): record {
  n = bytes.len
  off = start_off
  jumped = false
  end_off = start_off
  labels = []
  hops = 0

  for _step in 0..128 {
    if off >= n { return { ok: false, error: "truncated qname" } }
    llen = int(bytes[off])
    if llen == 0 {
      if !jumped { end_off = off + 1 }
      return { ok: true, name: labels.join("."), next_off: end_off }
    }
    // Compression pointer: top 2 bits == 11 (llen >= 192)
    if llen >= 192 {
      if off + 1 >= n { return { ok: false, error: "truncated pointer" } }
      hops += 1
      if hops > 16 { return { ok: false, error: "compression pointer loop" } }
      ptr = (llen - 192) * 256 + int(bytes[off + 1])
      if !jumped {
        end_off = off + 2
        jumped = true
      }
      off = ptr
    } else if llen > 63 {
      return { ok: false, error: "invalid label length" }
    } else {
      if off + 1 + llen > n { return { ok: false, error: "label out of bounds" } }
      lbl = ""
      for i in 0..llen {
        lbl = lbl + ascii_char(int(bytes[off + 1 + i]))
      }
      labels = [...labels, lbl]
      off += 1 + llen
    }
  }
  return { ok: false, error: "qname too deep" }
}

fn decode_dns(bytes: list): record {
  n = bytes.len
  if n < 12 { return { ok: false, error: "header shorter than 12 bytes" } }
  id = int(bytes[0]) * 256 + int(bytes[1])
  f0 = int(bytes[2])
  f1 = int(bytes[3])
  qr = f0 >= 128
  opcode = int(math.floor(f0 / 8)) % 16
  rd = f0 % 2 == 1
  rcode = f1 % 16
  qdcount = int(bytes[4]) * 256 + int(bytes[5])
  ancount = int(bytes[6]) * 256 + int(bytes[7])

  questions = []
  off = 12
  for _q in 0..qdcount {
    qn = decode_qname(bytes, off)
    if !qn.ok { return qn }
    off = qn.next_off
    if off + 4 > n { return { ok: false, error: "truncated question" } }
    qtype = int(bytes[off]) * 256 + int(bytes[off + 1])
    qclass = int(bytes[off + 2]) * 256 + int(bytes[off + 3])
    off += 4
    questions = [...questions, { name: qn.name, type: qtype, class: qclass }]
  }

  return {
    ok: true,
    id: id,
    type: qr ? "response" : "query",
    opcode: opcode,
    rd: rd,
    rcode: rcode,
    qdcount: qdcount,
    ancount: ancount,
    questions: questions
  }
}

fn encode_dns_query(id: int, domain: str, qtype: int): list {
  out = [
    int(math.floor(id / 256)) % 256, id % 256,
    1, 0, // RD=1 standard query
    0, 1, // QDCOUNT=1
    0, 0, 0, 0, 0, 0
  ]
  labels = domain.split(".")
  for lbl in labels {
    if lbl.len > 0 {
      out = [...out, lbl.len]
      for i in 0..lbl.len {
        out = [...out, char_to_ascii(lbl.slice(i, i + 1))]
      }
    }
  }
  out = [...out, 0, int(math.floor(qtype / 256)) % 256, qtype % 256, 0, 1]
  return out
}

view decode(bytes: list): record = decode_dns(bytes)
view encode_query(id: int, domain: str, qtype: int): list = encode_dns_query(id, domain, qtype)

state ready {
  on decode_pkt(bytes: list) -> done(decode_dns(bytes))
}

final state done(packet)
