/// Port of Redis RESP2/RESP3 Wire Framing Codec & Streaming Statechart (MIT License).
/// Spec: https://redis.io/docs/reference/protocol-spec/
///
/// Pure recursive RESP decoder + encoder + Sans-I/O streaming statechart:
/// - Supports `+` Simple String, `-` Error, `:` Integer, `$` Bulk String (including `$-1` null),
///   `_` RESP3 Null, `#t`/`#f` RESP3 Booleans, and `*` Nested Arrays!
/// - Enforces `max_depth = 16` and `max_bulk_bytes` DoS limits with formal invariants.

input max_bulk_bytes: int = 65536

var buf: str = ""
var frames_decoded: int = 0

invariant buf.len <= max_bulk_bytes + 128
invariant frames_decoded >= 0

fn find_crlf(s: str, start: int): int {
  n = s.len
  lim = n - 1
  for i in start..lim {
    if s.slice(i, i + 1) == "\r" && s.slice(i + 1, i + 2) == "\n" {
      return i
    }
  }
  return -1
}

fn parse_resp_at(wire: str, pos: int, max_bulk: int, depth: int): record {
  n = wire.len
  if depth > 16 { return { status: "err", val: null, next: pos, error: "max depth exceeded" } }
  if pos >= n { return { status: "need_more", val: null, next: pos, error: "" } }
  prefix = wire.slice(pos, pos + 1)
  eol = find_crlf(wire, pos + 1)
  if eol < 0 { return { status: "need_more", val: null, next: pos, error: "" } }
  line = wire.slice(pos + 1, eol)
  after = eol + 2
  if prefix == "+" { return { status: "ok", val: line, next: after, error: "" } }
  if prefix == "-" { return { status: "ok", val: { error: line }, next: after, error: "" } }
  if prefix == ":" { return { status: "ok", val: int(line), next: after, error: "" } }
  if prefix == "_" { return { status: "ok", val: null, next: after, error: "" } }
  if prefix == "#" { return { status: "ok", val: line == "t", next: after, error: "" } }
  if prefix == "$" {
    blen = int(line)
    if blen == -1 { return { status: "ok", val: null, next: after, error: "" } }
    if blen < 0 || blen > max_bulk { return { status: "err", val: null, next: pos, error: "invalid bulk length" } }
    if after + blen + 2 > n { return { status: "need_more", val: null, next: pos, error: "" } }
    if wire.slice(after + blen, after + blen + 2) != "\r\n" {
      return { status: "err", val: null, next: pos, error: "missing bulk CRLF" }
    }
    return { status: "ok", val: wire.slice(after, after + blen), next: after + blen + 2, error: "" }
  }
  if prefix == "*" {
    alen = int(line)
    if alen == -1 { return { status: "ok", val: null, next: after, error: "" } }
    if alen < 0 || alen > 4096 { return { status: "err", val: null, next: pos, error: "invalid array length" } }
    items = []
    cur = after
    for _i in 0..alen {
      el = parse_resp_at(wire, cur, max_bulk, depth + 1)
      if el.status != "ok" { return el }
      items = [...items, el.val]
      cur = el.next
    }
    return { status: "ok", val: items, next: cur, error: "" }
  }
  return { status: "err", val: null, next: pos, error: "unknown RESP prefix" }
}

fn encode_cmd(args: list): str {
  out = "*" + str(args.len) + "\r\n"
  for a in args {
    s = str(a)
    out = out + "$" + str(s.len) + "\r\n" + s + "\r\n"
  }
  return out
}

view decode(wire: str): record = parse_resp_at(wire, 0, max_bulk_bytes, 0)
view encode_command(args: list): str = encode_cmd(args)
view decoded_count(): int = frames_decoded

state streaming {
  on feed(chunk: str) {
    combined = buf + chunk
    if combined.len > max_bulk_bytes + 128 {
      buf = ""
      -> errored("buffer overflow")
    }
    pos = 0
    for _k in 0..256 {
      r = parse_resp_at(combined, pos, max_bulk_bytes, 0)
      if r.status == "need_more" { break }
      if r.status == "err" {
        buf = ""
        -> errored(r.error)
      }
      frames_decoded += 1
      emit frame(r.val)
      pos = r.next
    }
    buf = combined.slice(pos, combined.len)
  }
}

final state errored(reason)
