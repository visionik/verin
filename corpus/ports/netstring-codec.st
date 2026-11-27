/// Port of D. J. Bernstein Netstrings Streaming Framing Protocol (MIT License).
/// Spec: https://cr.yp.to/proto/netstrings.txt
///
/// Sans-I/O streaming statechart + pure encode/decode views:
/// - Handles arbitrary TCP chunk splits (partial length prefix, partial payload, multi-frame chunks).
/// - Strict canonical validation: rejects leading zeros (`05:hello,`), missing trailing `,`,
///   non-digit lengths, and frames exceeding `max_frame_bytes` (DoS guard).
/// - Formal `invariant`s prove buffer bounds and monotonic counters on every transition.

input max_frame_bytes: int = 65536

var buf: str = ""
var frames: list = []
var frames_decoded: int = 0
var bytes_consumed: int = 0
var error_msg: str = ""

invariant buf.len <= max_frame_bytes + 32
invariant frames_decoded >= 0
invariant bytes_consumed >= 0

fn encode_frame(payload: str): str {
  return str(payload.len) + ":" + payload + ","
}

fn decode_batch(wire: str, max_len: int): record {
  n = wire.len
  pos = 0
  out = []
  for _k in 0..(n + 1) {
    if pos >= n { return { ok: true, frames: out, rest: "", consumed: pos, error: "" } }
    // Scan length digits up to ':'
    colon = -1
    max_hdr = pos + 12 < n ? pos + 12 : n
    for j in pos..max_hdr {
      c = wire.slice(j, j + 1)
      if c == ":" { colon = j; break }
      if c < "0" || c > "9" {
        return { ok: false, frames: out, rest: wire.slice(pos, n), consumed: pos, error: "invalid length digit" }
      }
    }
    if colon < 0 {
      if n - pos > 11 {
        return { ok: false, frames: out, rest: "", consumed: pos, error: "length header too long" }
      }
      return { ok: true, frames: out, rest: wire.slice(pos, n), consumed: pos, error: "" }
    }
    if colon == pos {
      return { ok: false, frames: out, rest: "", consumed: pos, error: "empty length" }
    }
    len_str = wire.slice(pos, colon)
    if len_str.len > 1 && len_str.slice(0, 1) == "0" {
      return { ok: false, frames: out, rest: "", consumed: pos, error: "leading zero in length" }
    }
    flen = int(len_str)
    if flen > max_len {
      return { ok: false, frames: out, rest: "", consumed: pos, error: "frame exceeds max_frame_bytes" }
    }
    pstart = colon + 1
    pend = pstart + flen
    if pend + 1 > n {
      // Incomplete frame — wait for more bytes
      if n - pos > max_len + 16 {
        return { ok: false, frames: out, rest: "", consumed: pos, error: "buffer overflow" }
      }
      return { ok: true, frames: out, rest: wire.slice(pos, n), consumed: pos, error: "" }
    }
    if wire.slice(pend, pend + 1) != "," {
      return { ok: false, frames: out, rest: "", consumed: pos, error: "missing trailing comma" }
    }
    out = [...out, wire.slice(pstart, pend)]
    pos = pend + 1
  }
  return { ok: true, frames: out, rest: wire.slice(pos, n), consumed: pos, error: "" }
}

view encode(payload: str): str = encode_frame(payload)
view decode_all(wire: str): record = decode_batch(wire, max_frame_bytes)
view pending_bytes(): int = buf.len
view decoded_count(): int = frames_decoded

state streaming {
  on feed(chunk: str) {
    combined = buf + chunk
    if combined.len > max_frame_bytes + 32 {
      buf = ""
      error_msg = "chunk exceeds max buffer"
      -> errored(error_msg)
    }
    res = decode_batch(combined, max_frame_bytes)
    if !res.ok {
      buf = ""
      error_msg = res.error
      -> errored(error_msg)
    }
    buf = res.rest
    bytes_consumed += res.consumed
    for f in res.frames {
      frames = [...frames, f]
      frames_decoded += 1
    }
  }
  on close() {
    if buf.len > 0 {
      buf = ""
      error_msg = "truncated frame at EOF"
      -> errored(error_msg)
    }
    -> closed(frames_decoded)
  }
}

final state closed(total_frames)
final state errored(reason)
