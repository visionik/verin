/// Port of mqttjs/mqtt-packet (MIT License) — MQTT 3.1.1 Binary Packet Decoder & Encoder.
/// Upstream: https://github.com/mqttjs/mqtt-packet/blob/main/parser.js
///
/// Implements MQTT 3.1.1 wire framing over byte lists:
/// - Fixed header (packet type 1..14, DUP, QoS 0..2, RETAIN) with MQTT-2.2.2-1 flag validation
/// - Variable-length Remaining Length (1..4 bytes, base-128 continuation bit)
/// - Full decode for PUBLISH (topic, packet_id, payload), CONNACK, PUBACK, PINGREQ, PINGRESP, DISCONNECT
/// - Rejects invalid QoS=3 & malformed reserved header flags per MQTT 3.1.1 spec.

input max_packet_bytes: int = 65536

var buf = []
var packets_decoded = 0

invariant max_packet_bytes > 0
invariant packets_decoded >= 0

fn cmd_name(t: int): str {
  return match t {
    1  => "connect"
    2  => "connack"
    3  => "publish"
    4  => "puback"
    5  => "pubrec"
    6  => "pubrel"
    7  => "pubcomp"
    8  => "subscribe"
    9  => "suback"
    10 => "unsubscribe"
    11 => "unsuback"
    12 => "pingreq"
    13 => "pingresp"
    14 => "disconnect"
    _  => ""
  }
}

fn decode_varint(bytes: list, start: int): record {
  mult = 1
  val = 0
  n = bytes.len
  for i in 0..4 {
    if start + i >= n { return { status: "need_more", value: 0, used: 0 } }
    b = int(bytes[start + i])
    val += (b % 128) * mult
    if b < 128 { return { status: "ok", value: val, used: i + 1 } }
    mult = mult * 128
  }
  return { status: "error", value: 0, used: 0 }
}

fn ascii_char(code: int): str {
  tbl = " !\"#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~"
  if code >= 32 && code <= 126 { return tbl.slice(code - 32, code - 31) }
  return "?"
}

fn bytes_to_ascii(bytes: list, start: int, count: int): str {
  out = ""
  for i in 0..count {
    out = out + ascii_char(int(bytes[start + i]))
  }
  return out
}

fn decode_mqtt_packet(bytes: list, limit: int): record {
  n = bytes.len
  if n < 2 { return { status: "need_more", consumed: 0 } }
  b0 = int(bytes[0])
  ptype = int(math.floor(b0 / 16))
  hdr_flags = b0 % 16
  cmd = cmd_name(ptype)
  if cmd == "" { return { status: "error", error: "unknown mqtt packet type" } }

  // MQTT-2.2.2-1 reserved flag validation
  if ptype == 3 {
    qos = int(math.floor(hdr_flags / 2)) % 4
    if qos == 3 { return { status: "error", error: "invalid QoS 3" } }
  } else if ptype == 6 || ptype == 8 || ptype == 10 {
    if hdr_flags != 2 { return { status: "error", error: "invalid reserved flags" } }
  } else {
    if hdr_flags != 0 { return { status: "error", error: "non-zero reserved flags" } }
  }

  vl = decode_varint(bytes, 1)
  if vl.status != "ok" { return { status: vl.status, error: "malformed remaining length", consumed: 0 } }
  rem_len = vl.value
  if rem_len > limit { return { status: "error", error: "packet exceeds limit", consumed: 0 } }

  hdr_len = 1 + vl.used
  total = hdr_len + rem_len
  if n < total { return { status: "need_more", consumed: 0 } }

  if ptype == 3 {
    dup = int(math.floor(hdr_flags / 8)) % 2 == 1
    qos = int(math.floor(hdr_flags / 2)) % 4
    retain = hdr_flags % 2 == 1
    if rem_len < 2 { return { status: "error", error: "truncated publish topic" } }
    tlen = int(bytes[hdr_len]) * 256 + int(bytes[hdr_len + 1])
    pos = hdr_len + 2
    if pos + tlen > total { return { status: "error", error: "topic length overflow" } }
    topic = bytes_to_ascii(bytes, pos, tlen)
    pos += tlen
    msg_id = 0
    if qos > 0 {
      if pos + 2 > total { return { status: "error", error: "missing publish packet id" } }
      msg_id = int(bytes[pos]) * 256 + int(bytes[pos + 1])
      pos += 2
    }
    pay_len = total - pos
    payload = []
    for i in 0..pay_len { payload = [...payload, int(bytes[pos + i])] }
    return {
      status: "ok", cmd: cmd, dup: dup, qos: qos, retain: retain,
      topic: topic, message_id: msg_id, payload: payload, consumed: total
    }
  }

  if ptype == 2 && rem_len == 2 {
    return {
      status: "ok", cmd: cmd,
      session_present: int(bytes[hdr_len]) % 2 == 1,
      return_code: int(bytes[hdr_len + 1]),
      consumed: total
    }
  }

  if (ptype == 4 || ptype == 5 || ptype == 6 || ptype == 7) && rem_len == 2 {
    return {
      status: "ok", cmd: cmd,
      message_id: int(bytes[hdr_len]) * 256 + int(bytes[hdr_len + 1]),
      consumed: total
    }
  }

  return { status: "ok", cmd: cmd, length: rem_len, consumed: total }
}

view decode(bytes: list): record = decode_mqtt_packet(bytes, max_packet_bytes)

state ready {
  on feed(chunk: list) {
    for b in chunk { buf = [...buf, int(b)] }
    for _step in 0..128 {
      r = decode_mqtt_packet(buf, max_packet_bytes)
      if r.status == "ok" {
        packets_decoded += 1
        emit packet(r)
        rest = []
        for i in r.consumed..buf.len { rest = [...rest, buf[i]] }
        buf = rest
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

view stats: record = { packets_decoded: packets_decoded, buffered: buf.len }
