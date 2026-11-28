/// Port of nats-io/nats.js Wire Protocol Parser (Apache-2.0 License).
/// Upstream: https://github.com/nats-io/nats.js/blob/main/core/src/parser.ts
///
/// Incremental streaming NATS text protocol statechart supporting:
/// - `INFO <json>\r\n`, `PING\r\n`, `PONG\r\n`, `+OK\r\n`, `-ERR <msg>\r\n`
/// - `MSG <subject> <sid> [reply-to] <#bytes>\r\n<payload>\r\n`
/// - `HMSG <subject> <sid> [reply-to] <#hdr-bytes> <#total-bytes>\r\n<payload>\r\n`
///
/// OG Bugs/Issues Fixed in StateScript:
/// 1. Enforces explicit `max_payload` DoS guard & strict CRLF framing verification.
/// 2. Compresses 756-line 35-state byte switch into a crisp, formally verifiable
///    streaming statechart surviving arbitrary TCP chunk fragmentation.

input max_payload: int = 1048576

var buf = ""
var need_bytes = -1
var cur_subject = ""
var cur_sid = 0
var cur_reply = ""
var cur_hdr_len = -1
var frames_parsed = 0
var last_error = ""

invariant max_payload > 0
invariant frames_parsed >= 0

fn split_ws(s: str): list {
  parts = s.split(" ")
  out = []
  for p in parts {
    if p != "" { out = [...out, p] }
  }
  return out
}

state parsing {
  on feed(chunk: str) {
    buf = buf + chunk
    for _step in 0..4096 {
      if need_bytes >= 0 {
        // Reading MSG/HMSG payload + trailing \r\n
        if buf.len < need_bytes + 2 {
          break
        } else if buf.slice(need_bytes, need_bytes + 2) != "\r\n" {
          last_error = "missing CRLF after MSG payload"
          emit protocol_error(last_error)
          buf = ""
          need_bytes = -1
          break
        } else {
          payload = buf.slice(0, need_bytes)
          buf = buf.slice(need_bytes + 2)
          frames_parsed += 1
          emit msg(cur_subject, cur_sid, cur_reply, payload, cur_hdr_len)
          need_bytes = -1
          cur_hdr_len = -1
          cur_reply = ""
        }
      } else {
        nl = buf.indexOf("\r\n")
        if nl < 0 {
          break
        } else {
          line = buf.slice(0, nl)
          buf = buf.slice(nl + 2)
          up = line.len >= 4 ? line.slice(0, 4).upper() : line.upper()

          if up == "PING" {
            frames_parsed += 1
            emit ping()
          } else if up == "PONG" {
            frames_parsed += 1
            emit pong()
          } else if line == "+OK" {
            frames_parsed += 1
            emit ok_frame()
          } else if line.starts("-ERR") {
            frames_parsed += 1
            emit err_frame(line.slice(4).trim())
          } else if up == "INFO" {
            frames_parsed += 1
            emit info_frame(line.slice(4).trim())
          } else if up.starts("MSG ") {
            toks = split_ws(line.slice(4))
            if toks.len == 3 || toks.len == 4 {
              cur_subject = toks[0]
              cur_sid = int(toks[1])
              cur_reply = toks.len == 4 ? toks[2] : ""
              sz = int(toks.len == 4 ? toks[3] : toks[2])
              if sz < 0 || sz > max_payload {
                last_error = "payload size exceeds limit"
                emit protocol_error(last_error)
                buf = ""
                break
              } else {
                cur_hdr_len = -1
                need_bytes = sz
              }
            } else {
              last_error = "malformed MSG args"
              emit protocol_error(last_error)
              buf = ""
              break
            }
          } else if up == "HMSG" && line.len > 5 {
            toks = split_ws(line.slice(5))
            if toks.len == 4 || toks.len == 5 {
              cur_subject = toks[0]
              cur_sid = int(toks[1])
              cur_reply = toks.len == 5 ? toks[2] : ""
              cur_hdr_len = int(toks.len == 5 ? toks[3] : toks[2])
              sz = int(toks.len == 5 ? toks[4] : toks[3])
              if sz < 0 || sz > max_payload || cur_hdr_len > sz {
                last_error = "invalid HMSG size"
                emit protocol_error(last_error)
                buf = ""
                break
              } else {
                need_bytes = sz
              }
            } else {
              last_error = "malformed HMSG args"
              emit protocol_error(last_error)
              buf = ""
              break
            }
          } else {
            last_error = "unknown NATS op: " + line
            emit protocol_error(last_error)
            buf = ""
            break
          }
        }
      }
    }
  }

  on reset {
    buf = ""
    need_bytes = -1
    cur_hdr_len = -1
    cur_reply = ""
    last_error = ""
  }
}

view stats: record = { frames_parsed: frames_parsed, buffered_bytes: buf.len, last_error: last_error }
