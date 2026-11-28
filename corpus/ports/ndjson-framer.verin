/// Port of NDJSON (Newline-Delimited JSON / JSON Lines) Streaming Framing Protocol (MIT License).
/// Spec: https://github.com/ndjson/ndjson-spec
///
/// Sans-I/O streaming statechart + pure batch views:
/// - Handles arbitrary chunk splits across UTF-8 JSON lines (`\n` and `\r\n`), skips blank lines.
/// - Validates each line with `json.decode` and rejects malformed JSON or oversized lines
///   exceeding `max_line_bytes` (DoS protection).
/// - Formal `invariant`s prove `buf.len <= max_line_bytes`, `records_decoded >= 0`,
///   and `bytes_consumed >= 0` across every state transition.

input max_line_bytes: int = 65536

var buf: str = ""
var records: list = []
var records_decoded: int = 0
var bytes_consumed: int = 0
var error_msg: str = ""

invariant buf.len <= max_line_bytes
invariant records_decoded >= 0
invariant bytes_consumed >= 0

fn decode_ndjson(wire: str, max_len: int): record {
  n = wire.len
  pos = 0
  out = []
  for _k in 0..(n + 1) {
    if pos >= n { return { ok: true, items: out, rest: "", consumed: pos, error: "" } }
    nl = -1
    for j in pos..n {
      if wire.slice(j, j + 1) == "\n" { nl = j; break }
    }
    if nl < 0 {
      rem = wire.slice(pos, n)
      if rem.len > max_len {
        return { ok: false, items: out, rest: "", consumed: pos, error: "line exceeds max_line_bytes" }
      }
      return { ok: true, items: out, rest: rem, consumed: pos, error: "" }
    }
    end_idx = nl > pos && wire.slice(nl - 1, nl) == "\r" ? nl - 1 : nl
    if end_idx - pos > max_len {
      return { ok: false, items: out, rest: "", consumed: pos, error: "line exceeds max_line_bytes" }
    }
    line = wire.slice(pos, end_idx).trim()
    pos = nl + 1
    if line == "" { continue }
    val = json.decode(line)
    if val == null && line != "null" {
      return { ok: false, items: out, rest: "", consumed: pos, error: "invalid JSON line" }
    }
    out = [...out, val]
  }
  return { ok: true, items: out, rest: "", consumed: pos, error: "" }
}

fn encode_ndjson(items: list): str {
  out = ""
  for item in items {
    out = out + json.encode(item) + "\n"
  }
  return out
}

view decode_lines(wire: str): record = decode_ndjson(wire, max_line_bytes)
view encode_lines(items: list): str = encode_ndjson(items)
view decoded_count(): int = records_decoded
view pending_bytes(): int = buf.len

state streaming {
  on feed(chunk: str) {
    combined = buf + chunk
    res = decode_ndjson(combined, max_line_bytes)
    if !res.ok {
      buf = ""
      error_msg = res.error
      -> errored(error_msg)
    }
    buf = res.rest
    bytes_consumed += res.consumed
    for it in res.items {
      records = [...records, it]
      records_decoded += 1
    }
  }
  on close() {
    if buf.trim() != "" {
      res = decode_ndjson(buf + "\n", max_line_bytes)
      buf = ""
      if !res.ok {
        error_msg = res.error
        -> errored(error_msg)
      }
      for it in res.items {
        records = [...records, it]
        records_decoded += 1
      }
    } else {
      buf = ""
    }
    -> closed(records_decoded)
  }
}

final state closed(total_records)
final state errored(reason)
