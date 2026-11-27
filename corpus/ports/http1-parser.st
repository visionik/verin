/// Port of creationix/http-parser-js (MIT License) — Incremental HTTP/1.1 Parser Statechart.
/// Upstream: https://github.com/creationix/http-parser-js/blob/master/http-parser.js
///
/// OG Bugs/Issues Fixed in StateScript:
/// 1. Rejects simultaneous `Content-Length` + `Transfer-Encoding: chunked` (RFC 9112 §6.3
///    HTTP Request Smuggling prevention).
/// 2. Enforces strict `max_header_bytes` invariant and rejects negative Content-Length.
/// 3. Survives arbitrary 1-byte TCP chunk fragmentation and HTTP/1.1 keep-alive pipelining.

input max_header_bytes: int = 8192

var buf = ""
// parser phase: 0 = head (request-line + headers), 1 = fixed body, 2 = chunked body
var phase = 0
var cur_method = ""
var cur_path = ""
var cur_version = ""
var cur_headers = {}
var need_body = 0
var body_acc = ""
var requests_parsed = 0

invariant max_header_bytes > 0
invariant requests_parsed >= 0

fn parse_hex(s: str): int {
  t = s.trim().lower()
  if t == "" { return -1 }
  val = 0
  for i in 0..t.len {
    ch = t.slice(i, i + 1)
    d = match ch {
      "0" => 0
      "1" => 1
      "2" => 2
      "3" => 3
      "4" => 4
      "5" => 5
      "6" => 6
      "7" => 7
      "8" => 8
      "9" => 9
      "a" => 10
      "b" => 11
      "c" => 12
      "d" => 13
      "e" => 14
      "f" => 15
      _   => -1
    }
    if d < 0 { return -1 }
    val = val * 16 + d
  }
  return val
}

state ready {
  on feed(chunk: str) {
    buf = buf + chunk
    for _step in 0..512 {
      if phase == 0 {
        hdr_end = buf.indexOf("\r\n\r\n")
        if hdr_end < 0 {
          if buf.len > max_header_bytes {
            emit parse_error("max header size exceeded")
            buf = ""
          }
          break
        } else if hdr_end > max_header_bytes {
          emit parse_error("max header size exceeded")
          buf = ""
          break
        } else {
          head = buf.slice(0, hdr_end)
          buf = buf.slice(hdr_end + 4)
          lines = head.split("\r\n")
          if lines.len == 0 {
            emit parse_error("empty request")
            break
          } else {
            req_parts = lines[0].split(" ")
            if req_parts.len != 3 || !req_parts[2].starts("HTTP/") {
              emit parse_error("malformed request line")
              break
            } else {
              cur_method = req_parts[0]
              cur_path = req_parts[1]
              cur_version = req_parts[2]
              cur_headers = {}
              has_cl = false
              cl_val = 0
              is_chunked = false
              bad = false

              for i in 1..lines.len {
                hl = lines[i]
                col = hl.indexOf(":")
                if col <= 0 {
                  bad = true
                  break
                } else {
                  hk = hl.slice(0, col).trim().lower()
                  hv = hl.slice(col + 1).trim()
                  cur_headers = cur_headers.set(hk, hv)
                  if hk == "content-length" {
                    has_cl = true
                    if !hv.matches("^[0-9]+$") {
                      bad = true
                    } else {
                      cl_val = int(hv)
                    }
                  } else if hk == "transfer-encoding" && hv.lower().has("chunked") {
                    is_chunked = true
                  }
                }
              }

              if bad {
                emit parse_error("malformed header")
                break
              } else if has_cl && is_chunked {
                // RFC 9112 §6.3 request smuggling protection
                emit parse_error("conflicting content-length and transfer-encoding")
                break
              } else if is_chunked {
                body_acc = ""
                phase = 2
              } else if has_cl && cl_val > 0 {
                need_body = cl_val
                phase = 1
              } else {
                requests_parsed += 1
                emit request(cur_method, cur_path, cur_version, cur_headers, "")
              }
            }
          }
        }
      } else if phase == 1 {
        if buf.len < need_body {
          break
        } else {
          body = buf.slice(0, need_body)
          buf = buf.slice(need_body)
          phase = 0
          need_body = 0
          requests_parsed += 1
          emit request(cur_method, cur_path, cur_version, cur_headers, body)
        }
      } else {
        // phase == 2: chunked transfer encoding
        nl = buf.indexOf("\r\n")
        if nl < 0 {
          break
        } else {
          sz_line = buf.slice(0, nl)
          semi = sz_line.indexOf(";")
          hex_s = semi >= 0 ? sz_line.slice(0, semi) : sz_line
          csz = parse_hex(hex_s)
          if csz < 0 {
            emit parse_error("invalid chunk size")
            buf = ""
            phase = 0
            break
          } else if csz == 0 {
            if buf.len < nl + 4 {
              break
            } else {
              buf = buf.slice(nl + 4)
              phase = 0
              requests_parsed += 1
              emit request(cur_method, cur_path, cur_version, cur_headers, body_acc)
              body_acc = ""
            }
          } else if buf.len < nl + 2 + csz + 2 {
            break
          } else {
            body_acc = body_acc + buf.slice(nl + 2, nl + 2 + csz)
            buf = buf.slice(nl + 2 + csz + 2)
          }
        }
      }
    }
  }

  on reset {
    buf = ""
    phase = 0
    need_body = 0
    body_acc = ""
  }
}

view stats: record = { requests_parsed: requests_parsed, phase: phase, buffered: buf.len }
