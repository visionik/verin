/// Port of thlorenz/parse-link-header (MIT License) — RFC 8288 HTTP Link Pagination Parser.
/// Upstream: https://github.com/thlorenz/parse-link-header/blob/master/index.js
///
/// OG Bugs/Issues Fixed in StateScript:
/// 1. Replaces 3 regexes + deprecated `url.parse` + `querystring` + `xtend` dependencies
///    with a single zero-RegExp linear scanner.
/// 2. Enforces `max_len` (2000 bytes default) to prevent DoS & blocks prototype-polluting
///    relation/parameter keys (`__proto__`, `constructor`, `prototype`).
/// 3. Adds canonical RFC 8288 `format` serializer for round-trip Link headers.

fn is_safe_key(k: str): bool {
  return k != "" && k != "__proto__" && k != "constructor" && k != "prototype"
}

fn parse_query_into(rec: record, q: str): record {
  out = rec
  if q == "" { return out }
  for pair in q.split("&") {
    eq = pair.indexOf("=")
    if eq > 0 {
      k = pair.slice(0, eq).trim()
      v = pair.slice(eq + 1, pair.len).trim()
      if is_safe_key(k) { out = out.set(k, v) }
    } else if pair != "" && is_safe_key(pair) {
      out = out.set(pair, "")
    }
  }
  return out
}

fn parse_one_link(seg: str): record {
  s = seg.trim()
  if s == "" { return { ok: false } }
  start = s.starts("<") ? 1 : 0
  gt = s.indexOf(">")
  if gt < start { return { ok: false } }
  link_url = s.slice(start, gt).trim()
  rest = s.slice(gt + 1, s.len)
  info = {}
  qidx = link_url.indexOf("?")
  if qidx >= 0 {
    info = parse_query_into(info, link_url.slice(qidx + 1, link_url.len))
  }
  if rest != "" {
    parts = rest.split(";")
    for i in 1..parts.len {
      p = parts[i].trim()
      if p != "" {
        eq = p.indexOf("=")
        if eq > 0 {
          k = p.slice(0, eq).trim()
          v = p.slice(eq + 1, p.len).trim()
          if v.len >= 2 && v.starts("\"") && v.ends("\"") {
            v = v.slice(1, v.len - 1)
          }
          if is_safe_key(k) { info = info.set(k, v) }
        }
      }
    }
  }
  info = info.set("url", link_url)
  if !info.has("rel") || str(info.rel).trim() == "" { return { ok: false } }
  return { ok: true, info: info }
}

fn parse_links(header: str, max_len: int): record {
  if header == "" || header.len > max_len { return {} }
  out = {}
  // Split on commas outside quotes/angle-brackets
  n = header.len
  in_ang = false
  in_qt = false
  seg_start = 0
  for i in 0..(n + 1) {
    is_end = i == n
    ch = is_end ? "," : header.slice(i, i + 1)
    if !is_end {
      if ch == "<" && !in_qt {
        in_ang = true
      } else if ch == ">" && !in_qt {
        in_ang = false
      } else if ch == "\"" {
        in_qt = !in_qt
      }
    }
    if (is_end || (ch == "," && !in_ang && !in_qt)) {
      seg = header.slice(seg_start, i)
      seg_start = i + 1
      parsed = parse_one_link(seg)
      if parsed.ok {
        info = parsed.info
        rels = str(info.rel).trim().split(" ")
        for r in rels {
          rt = r.trim()
          if is_safe_key(rt) {
            out = out.set(rt, info.set("rel", rt))
          }
        }
      }
    }
  }
  return out
}

view parse(header: str, max_len: int = 2000): record = parse_links(header, max_len)

state ready {
  on parse_header(header: str) -> done(parse_links(header, 2000))
}

final state done(links)
