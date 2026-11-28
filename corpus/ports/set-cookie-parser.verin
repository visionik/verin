/// Port of nfriedly/set-cookie-parser (MIT License) — RFC 6265bis HTTP Set-Cookie Parser.
/// Upstream: https://github.com/nfriedly/set-cookie-parser/blob/master/lib/set-cookie.js
///
/// Zero-RegExp Set-Cookie header parser & comma-joined multi-cookie splitter:
/// - Correctly splits combined `Set-Cookie` headers without choking on commas inside
///   `Expires=Wed, 21 Oct 2015 07:28:00 GMT` dates!
/// - Parses `name`, `value`, `maxAge`, `expires`, `domain`, `path`, `secure`, `httpOnly`,
///   `sameSite`, and `partitioned` while blocking prototype-polluting attribute keys.

fn is_ws(ch: str): bool {
  return ch == " " || ch == "\t"
}

fn is_safe_attr(k: str): bool {
  return k != "" && k != "__proto__" && k != "constructor" && k != "prototype"
}

fn split_cookies(raw: str): list {
  n = raw.len
  if n == 0 { return [] }
  out = []
  pos = 0
  start = 0
  for _k in 0..(n + 1) {
    if pos >= n { break }
    ch = raw.slice(pos, pos + 1)
    if ch == "," {
      comma_pos = pos
      j = pos + 1
      for _ws in 0..n {
        if j >= n || !is_ws(raw.slice(j, j + 1)) { break }
        j += 1
      }
      next_start = j
      for _sc in 0..n {
        if j >= n { break }
        c = raw.slice(j, j + 1)
        if c == "=" || c == ";" || c == "," { break }
        j += 1
      }
      if j < n && raw.slice(j, j + 1) == "=" {
        seg = raw.slice(start, comma_pos).trim()
        if seg != "" { out = [...out, seg] }
        start = next_start
        pos = next_start
      } else {
        pos = comma_pos + 1
      }
    } else {
      pos += 1
    }
  }
  tail = raw.slice(start, n).trim()
  if tail != "" { out = [...out, tail] }
  return out
}

fn parse_one(header: str): record {
  parts = header.split(";")
  if parts.len == 0 { return { name: "", value: "" } }
  first = parts[0].trim()
  eq = first.indexOf("=")
  cname = eq >= 0 ? first.slice(0, eq).trim() : ""
  cval = eq >= 0 ? first.slice(eq + 1, first.len).trim() : first
  cookie = { name: cname, value: cval }
  for i in 1..parts.len {
    p = parts[i].trim()
    if p == "" { continue }
    peq = p.indexOf("=")
    k = peq >= 0 ? p.slice(0, peq).trim().lower() : p.lower()
    v = peq >= 0 ? p.slice(peq + 1, p.len).trim() : ""
    if !is_safe_attr(k) { continue }
    if k == "max-age" {
      cookie = cookie.set("maxAge", int(v))
    } else if k == "secure" {
      cookie = cookie.set("secure", true)
    } else if k == "httponly" {
      cookie = cookie.set("httpOnly", true)
    } else if k == "samesite" {
      cookie = cookie.set("sameSite", v)
    } else if k == "partitioned" {
      cookie = cookie.set("partitioned", true)
    } else {
      cookie = cookie.set(k, v)
    }
  }
  return cookie
}

fn parse_all(combined: str): list {
  segs = split_cookies(combined)
  out = []
  for seg in segs {
    out = [...out, parse_one(seg)]
  }
  return out
}

view parse_string(header: str): record = parse_one(header)
view split(combined: str): list = split_cookies(combined)
view parse(combined: str): list = parse_all(combined)

state ready {
  on decode(combined: str) -> done(parse_all(combined))
}

final state done(cookies)
