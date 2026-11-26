/// Port of NodeRedis/node-redis-parser (MIT License) — Sans-I/O Redis RESP2 Streaming Parser.
/// Upstream: https://github.com/NodeRedis/node-redis-parser/blob/master/lib/parser.js
///
/// OG Bugs/Issues Fixed in StateScript:
/// 1. Unvalidated `\rX` framing smuggling: OG checked `if (c1 === 13) offset = offset + 1`
///    WITHOUT verifying the next byte is `\n` (`10`)! Here every RESP2 frame strictly requires `\r\n`.
/// 2. Corrupted negative/non-numeric length parsing: OG `parseLength` computed `(number*10)+(c1-48)`
///    without checking digits or sign, so `$a\r\n` or `$/\r\n` produced negative numbers and silently
///    returned `null` (Null Bulk String) instead of a protocol error! Here only exact `-1` is null,
///    and any non-integer length emits a fatal `protocol_error` and transitions to `error`.

var buf = ""
var replies_count = 0

view buffered_bytes: int = buf.len
view total_replies: int = replies_count

emits reply(value), reply_error(message: str), protocol_error(message: str)

// Parses one complete RESP2 value starting at `pos` in `s`.
// Returns `{ status: "need_more" }`, `{ status: "bad", msg }`, or `{ status: "ok", kind, value, next }`.
fn parse_value(s: str, pos: int): record {
  if pos >= s.len { return { status: "need_more" } }
  prefix = s.slice(pos, pos + 1)
  crlf = s.indexOf("\r\n", pos + 1)

  if prefix == "+" {
    if crlf == -1 { return { status: "need_more" } }
    // Fix OG bug: reject bare `\r` before `\r\n`
    line = s.slice(pos + 1, crlf)
    if line.has("\r") { return { status: "bad", msg: "Invalid bare CR in simple string" } }
    return { status: "ok", kind: "reply", value: line, next: crlf + 2 }
  }

  if prefix == "-" {
    if crlf == -1 { return { status: "need_more" } }
    line = s.slice(pos + 1, crlf)
    if line.has("\r") { return { status: "bad", msg: "Invalid bare CR in error" } }
    return { status: "ok", kind: "error", value: line, next: crlf + 2 }
  }

  if prefix == ":" {
    if crlf == -1 { return { status: "need_more" } }
    num_str = s.slice(pos + 1, crlf)
    if !num_str.isInt() { return { status: "bad", msg: "Invalid RESP integer: " + num_str } }
    return { status: "ok", kind: "reply", value: int(num_str), next: crlf + 2 }
  }

  if prefix == "$" {
    if crlf == -1 { return { status: "need_more" } }
    len_str = s.slice(pos + 1, crlf)
    // Fix OG bug: strictly validate integer length; only exact `-1` is Null Bulk String!
    if !len_str.isInt() { return { status: "bad", msg: "Invalid bulk string length: " + len_str } }
    blen = int(len_str)
    if blen == -1 { return { status: "ok", kind: "reply", value: null, next: crlf + 2 } }
    if blen < -1 { return { status: "bad", msg: "Negative bulk string length: " + len_str } }
    body_start = crlf + 2
    body_end = body_start + blen
    if body_end + 2 > s.len { return { status: "need_more" } }
    if s.slice(body_end, body_end + 2) != "\r\n" {
      return { status: "bad", msg: "Bulk string missing trailing CRLF" }
    }
    return { status: "ok", kind: "reply", value: s.slice(body_start, body_end), next: body_end + 2 }
  }

  if prefix == "*" {
    if crlf == -1 { return { status: "need_more" } }
    cnt_str = s.slice(pos + 1, crlf)
    if !cnt_str.isInt() { return { status: "bad", msg: "Invalid array length: " + cnt_str } }
    cnt = int(cnt_str)
    if cnt == -1 { return { status: "ok", kind: "reply", value: null, next: crlf + 2 } }
    if cnt < -1 { return { status: "bad", msg: "Negative array length: " + cnt_str } }
    return parse_array_items(s, crlf + 2, cnt, [])
  }

  return { status: "bad", msg: "Protocol error, unexpected prefix: " + prefix }
}

fn parse_array_items(s: str, pos: int, remaining: int, acc: list): record {
  if remaining == 0 {
    return { status: "ok", kind: "reply", value: acc, next: pos }
  }
  item = parse_value(s, pos)
  if item.status != "ok" { return item }
  val = item.kind == "error" ? { error: item.value } : item.value
  return parse_array_items(s, item.next, remaining - 1, [...acc, val])
}

fn parse_all_frames(s: str, pos: int, items: list): record {
  if pos >= s.len { return { status: "ok", items: items, rest: "" } }
  res = parse_value(s, pos)
  if res.status == "need_more" { return { status: "ok", items: items, rest: s.slice(pos) } }
  if res.status == "bad" { return { status: "bad", items: items, msg: res.msg } }
  return parse_all_frames(s, res.next, [...items, { kind: res.kind, value: res.value }])
}

state ready {
  on reset {
    buf = ""
  }

  on feed(chunk: str) {
    parsed = parse_all_frames(buf + chunk, 0, [])
    for it in parsed.items {
      replies_count += 1
      if it.kind == "error" {
        emit reply_error(it.value)
      } else {
        emit reply(it.value)
      }
    }
    if parsed.status == "bad" {
      buf = ""
      emit protocol_error(parsed.msg)
      -> failed(parsed.msg)
    }
    buf = parsed.rest
  }
}

state failed(reason: str) {
  on reset {
    buf = ""
    -> ready
  }
}
