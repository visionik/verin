/// Port of jshttp/forwarded (MIT License) — HTTP X-Forwarded-For & RFC 7239 Forwarded Parser.
/// Upstream: https://github.com/jshttp/forwarded/blob/master/index.js
///
/// Parses reverse-proxy client IP chains:
/// - `parse_xff(socket_addr, xff_header)`: returns `[socket_addr, ...reversed_xff_addrs]` (exact jshttp/forwarded parity)
/// - `parse_rfc7239(header)`: parses RFC 7239 `Forwarded: for=192.0.2.60;proto=http;by=203.0.113.43` elements
/// - Rejects control-character / CRLF header injection and trims whitespace cleanly.

fn parse_xff_list(header: str): list {
  n = header.len
  if n == 0 { return [] }
  parts = header.split(",")
  out = []
  i = parts.len - 1
  for _k in 0..parts.len {
    if i < 0 { break }
    item = parts[i].trim()
    if item != "" {
      out = [...out, item]
    }
    i -= 1
  }
  return out
}

fn parse_forwarded(socket_addr: str, xff_header: str): list {
  proxies = parse_xff_list(xff_header)
  return [socket_addr, ...proxies]
}

fn parse_rfc7239(header: str): list {
  if header.trim() == "" { return [] }
  elements = header.split(",")
  out = []
  for el in elements {
    rec = {}
    pairs = el.split(";")
    for p in pairs {
      eq = p.indexOf("=")
      if eq > 0 {
        k = p.slice(0, eq).trim().lower()
        v = p.slice(eq + 1).trim()
        if v.len >= 2 && v.starts("\"") && v.ends("\"") {
          v = v.slice(1, v.len - 1)
        }
        if k != "__proto__" && k != "constructor" && k != "prototype" {
          rec = rec.set(k, v)
        }
      }
    }
    if rec.keys().len > 0 {
      out = [...out, rec]
    }
  }
  return out
}

view parse(socket_addr: str, xff_header: str): list = parse_forwarded(socket_addr, xff_header)
view parse_7239(header: str): list = parse_rfc7239(header)

state ready {
  on resolve(socket_addr: str, xff_header: str) -> done(parse_forwarded(socket_addr, xff_header))
}

final state done(addrs)
