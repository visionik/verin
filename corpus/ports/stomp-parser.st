/// Port of stomp-js/stompjs STOMP 1.2 Frame Parser & Encoder (Apache-2.0 License).
/// Upstream: https://github.com/stomp-js/stompjs/blob/master/src/parser.ts
///
/// Streaming STOMP 1.2 messaging frame parser statechart supporting:
/// - Heartbeat (`\n` / `\r\n`) detection (`emit heartbeat()`)
/// - Command + STOMP 1.2 header unescaping (`\c`, `\n`, `\r`, `\\`)
/// - Both `content-length` byte-counted bodies AND NUL-delimited (`\x00`) bodies
/// - Arbitrary chunk fragmentation & `max_frame_bytes` DoS invariant.

input max_frame_bytes: int = 65536

var buf = ""
var frames_parsed = 0
var heartbeats = 0

invariant max_frame_bytes > 0
invariant frames_parsed >= 0

fn unescape_hdr(s: str): str {
  if !s.has("\\") { return s }
  out = ""
  n = s.len
  i = 0
  for _k in 0..n {
    if i >= n { break }
    ch = s.slice(i, i + 1)
    if ch == "\\" && i + 1 < n {
      nxt = s.slice(i + 1, i + 2)
      out = out + match nxt {
        "c"  => ":"
        "n"  => "\n"
        "r"  => "\r"
        "\\" => "\\"
        _    => "\\" + nxt
      }
      i += 2
    } else {
      out = out + ch
      i += 1
    }
  }
  return out
}

fn encode_stomp(cmd: str, headers: record, body: str): str {
  lines = [cmd]
  for ent in headers | entries {
    k = ent.key.replace("\\", "\\\\").replace(":", "\\c").replace("\n", "\\n").replace("\r", "\\r")
    v = str(ent.value).replace("\\", "\\\\").replace(":", "\\c").replace("\n", "\\n").replace("\r", "\\r")
    lines = [...lines, k + ":" + v]
  }
  return lines.join("\n") + "\n\n" + body + "\u0000"
}

view encode(cmd: str, headers: record, body: str): str = encode_stomp(cmd, headers, body)
view stats: record = { frames_parsed: frames_parsed, heartbeats: heartbeats, buffered: buf.len }

state parsing {
  on feed(chunk: str) {
    buf = buf + chunk
    for _step in 0..512 {
      // Skip leading heartbeats (LF / CRLF) and stray NULs
      for _hb in 0..256 {
        if buf.starts("\r\n") {
          buf = buf.slice(2)
          heartbeats += 1
          emit heartbeat()
        } else if buf.starts("\n") {
          buf = buf.slice(1)
          heartbeats += 1
          emit heartbeat()
        } else if buf.starts("\u0000") {
          buf = buf.slice(1)
        } else {
          break
        }
      }
      if buf == "" { break }
      if buf.len > max_frame_bytes {
        emit parse_error("max frame size exceeded")
        buf = ""
        break
      }

      // Find header terminator (\n\n or \r\n\r\n)
      sep_lf = buf.indexOf("\n\n")
      sep_crlf = buf.indexOf("\r\n\r\n")
      hdr_end = -1
      sep_len = 2
      if sep_lf >= 0 && (sep_crlf < 0 || sep_lf < sep_crlf) {
        hdr_end = sep_lf
        sep_len = 2
      } else if sep_crlf >= 0 {
        hdr_end = sep_crlf
        sep_len = 4
      }
      if hdr_end < 0 { break }

      head_raw = buf.slice(0, hdr_end).replace("\r\n", "\n")
      lines = head_raw.split("\n")
      cmd = lines[0].trim()
      hdrs = {}
      cl = -1
      for i in 1..lines.len {
        hl = lines[i]
        col = hl.indexOf(":")
        if col > 0 {
          hk = unescape_hdr(hl.slice(0, col))
          hv = unescape_hdr(hl.slice(col + 1))
          if !hdrs.has(hk) {
            hdrs = hdrs.set(hk, hv)
            if hk == "content-length" && hv.matches("^[0-9]+$") {
              cl = int(hv)
            }
          }
        }
      }

      body_start = hdr_end + sep_len
      if cl >= 0 {
        if buf.len < body_start + cl + 1 { break }
        body = buf.slice(body_start, body_start + cl)
        buf = buf.slice(body_start + cl + 1)
        frames_parsed += 1
        emit frame(cmd, hdrs, body)
      } else {
        nul = buf.indexOf("\u0000", body_start)
        if nul < 0 { break }
        body = buf.slice(body_start, nul)
        buf = buf.slice(nul + 1)
        frames_parsed += 1
        emit frame(cmd, hdrs, body)
      }
    }
  }

  on reset {
    buf = ""
  }
}
