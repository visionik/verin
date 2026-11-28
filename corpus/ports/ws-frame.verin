/// Port of websockets/ws RFC 6455 Frame Receiver & Encoder (MIT License).
/// Upstream: https://github.com/websockets/ws/blob/master/lib/receiver.js
///
/// RFC 6455 WebSocket binary frame parser & encoder using v0.5/v0.6 `i32[]` and hardware bit ops:
/// - FIN, RSV1-3, 4-bit opcode (text/binary/close/ping/pong/continuation)
/// - 7-bit, 16-bit (126), and 64-bit (127) extended payload lengths
/// - 4-byte XOR masking key & unmasking
/// - Formal RFC 6455 safety checks: rejects fragmented control frames, control frames >125B,
///   non-zero RSV bits, and payloads exceeding `max_payload`.

input max_payload: int = 65536

var buf = []
var frames_decoded = 0

invariant max_payload > 0
invariant frames_decoded >= 0

fn decode_one_frame(bytes: list, limit: int): record {
  n = bytes.len
  if n < 2 { return { status: "need_more", consumed: 0 } }
  b0 = int(bytes[0])
  b1 = int(bytes[1])
  fin = b0 >= 128
  rsv = b0.shr(4).band(7)
  opcode = b0.band(15)
  masked = b1 >= 128
  plen = b1.band(127)

  if rsv != 0 { return { status: "error", error: "non-zero RSV bits" } }
  is_ctrl = opcode >= 8
  if is_ctrl && (!fin || plen > 125) {
    return { status: "error", error: "invalid control frame" }
  }

  pos = 2
  if plen == 126 {
    if n < 4 { return { status: "need_more", consumed: 0 } }
    plen = int(bytes[2]).shl(8).bor(int(bytes[3]))
    pos = 4
  } else if plen == 127 {
    if n < 10 { return { status: "need_more", consumed: 0 } }
    plen = int(bytes[6]) * 16777216 + int(bytes[7]) * 65536 + int(bytes[8]) * 256 + int(bytes[9])
    pos = 10
  }

  if plen > limit { return { status: "error", error: "max payload exceeded" } }

  total = pos + (masked ? 4 : 0) + plen
  if n < total { return { status: "need_more", consumed: 0 } }

  payload = i32[](cap: plen)
  if masked {
    m0 = int(bytes[pos])
    m1 = int(bytes[pos + 1])
    m2 = int(bytes[pos + 2])
    m3 = int(bytes[pos + 3])
    pstart = pos + 4
    for i in 0..plen {
      r = i.band(3)
      mk = r == 0 ? m0 : (r == 1 ? m1 : (r == 2 ? m2 : m3))
      payload.push(int(bytes[pstart + i]).bxor(mk))
    }
  } else {
    for i in 0..plen {
      payload.push(int(bytes[pos + i]))
    }
  }

  return {
    status: "ok",
    fin: fin,
    opcode: opcode,
    masked: masked,
    length: plen,
    payload: payload,
    consumed: total
  }
}

fn encode_ws_frame(opcode: int, payload: list, fin: bool): list {
  b0 = (fin ? 128 : 0).bor(opcode.band(15))
  plen = payload.len
  out = i32[](cap: plen + 10)
  out.push(b0)
  if plen < 126 {
    out.push(plen)
  } else if plen < 65536 {
    out.push(126)
    out.push(plen.shr(8))
    out.push(plen.band(255))
  } else {
    out.push(127)
    out.push(0)
    out.push(0)
    out.push(0)
    out.push(0)
    out.push(plen.shr(24).band(255))
    out.push(plen.shr(16).band(255))
    out.push(plen.shr(8).band(255))
    out.push(plen.band(255))
  }
  for b in payload { out.push(int(b)) }
  return out
}

view decode_frame(bytes: list): record = decode_one_frame(bytes, max_payload)
view encode_frame(opcode: int, payload: list, fin: bool): list = encode_ws_frame(opcode, payload, fin)

state ready {
  on feed(chunk: list) {
    buf = buf.len == 0 ? chunk : [...buf, ...chunk]
    for _step in 0..256 {
      r = decode_one_frame(buf, max_payload)
      if r.status == "ok" {
        frames_decoded += 1
        emit frame(r.fin, r.opcode, r.payload)
        buf = buf.slice(r.consumed)
      } else if r.status == "error" {
        emit protocol_error(r.error)
        buf = []
        break
      } else {
        break
      }
    }
  }
}

view stats: record = { frames_decoded: frames_decoded, buffered: buf.len }
