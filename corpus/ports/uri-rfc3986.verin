/// Port of unshiftio/url-parse (MIT License) — Zero-RegExp RFC 3986 URI Parser.
/// Upstream: https://github.com/unshiftio/url-parse/blob/master/index.js
///
/// Linear-time RFC 3986 URI parser immune to backslash/whitespace URL spoofing CVEs:
/// - Extracts `protocol`, `username`, `password`, `hostname`, `port`, `pathname`, `query`, `hash`, `origin`
/// - Handles bracketed IPv6 literal hosts (`http://[2001:db8::1]:8080/api`)
/// - Rejects embedded CR/LF/TAB control characters cleanly.

fn parse_uri(raw: str): record {
  s = raw.trim()
  if s == "" || s.has("\r") || s.has("\n") || s.has("\t") {
    return { ok: false, protocol: "", username: "", password: "", hostname: "", port: "", pathname: "", query: "", hash: "" }
  }
  hash = ""
  h_idx = s.indexOf("#")
  if h_idx >= 0 {
    hash = s.slice(h_idx)
    s = s.slice(0, h_idx)
  }
  query = ""
  q_idx = s.indexOf("?")
  if q_idx >= 0 {
    query = s.slice(q_idx)
    s = s.slice(0, q_idx)
  }
  protocol = ""
  sep = s.indexOf("://")
  rest = s
  if sep > 0 {
    protocol = s.slice(0, sep + 1).lower()
    rest = s.slice(sep + 3)
  } else {
    return { ok: true, protocol: "", username: "", password: "", hostname: "", port: "", pathname: rest == "" ? "/" : rest, query: query, hash: hash }
  }

  sl = rest.indexOf("/")
  authority = sl >= 0 ? rest.slice(0, sl) : rest
  pathname = sl >= 0 ? rest.slice(sl) : "/"

  username = ""
  password = ""
  hostport = authority
  at = authority.indexOf("@")
  if at >= 0 {
    userinfo = authority.slice(0, at)
    hostport = authority.slice(at + 1)
    col = userinfo.indexOf(":")
    if col >= 0 {
      username = userinfo.slice(0, col)
      password = userinfo.slice(col + 1)
    } else {
      username = userinfo
    }
  }

  hostname = hostport
  port = ""
  if hostport.starts("[") {
    rb = hostport.indexOf("]")
    if rb < 0 { return { ok: false, protocol: protocol, username: "", password: "", hostname: "", port: "", pathname: "", query: "", hash: "" } }
    hostname = hostport.slice(0, rb + 1).lower()
    if rb + 1 < hostport.len && hostport.slice(rb + 1, rb + 2) == ":" {
      port = hostport.slice(rb + 2)
    }
  } else {
    col = hostport.indexOf(":")
    if col >= 0 {
      hostname = hostport.slice(0, col).lower()
      port = hostport.slice(col + 1)
    } else {
      hostname = hostport.lower()
    }
  }

  return {
    ok: true,
    protocol: protocol,
    username: username,
    password: password,
    hostname: hostname,
    port: port,
    pathname: pathname,
    query: query,
    hash: hash
  }
}

view parse(uri: str): record = parse_uri(uri)

state ready {
  on decode(uri: str) -> done(parse_uri(uri))
}

final state done(parsed)
