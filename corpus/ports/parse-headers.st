/// Port of kesla/parse-headers (MIT License) — Raw HTTP Response Header Block Parser.
/// Upstream: https://github.com/kesla/parse-headers/blob/master/parse-headers.js
///
/// OG Bugs/Security Issues Fixed in StateScript:
/// 1. OG corrupts lines missing `:` (`row.slice(0, -1)`!) and suffers from prototype
///    pollution (`__proto__`, `constructor`, `prototype`).
/// 2. StateScript skips lines without `:`, strips CRLF cleanly, lowercases header names,
///    blocks unsafe keys, and promotes repeated headers (e.g. `set-cookie`) to lists!

fn is_safe_hdr(k: str): bool {
  return k != "" && k != "__proto__" && k != "constructor" && k != "prototype"
}

fn parse_hdr_block(raw: str): record {
  trimmed = raw.trim()
  if trimmed == "" { return {} }
  out = {}
  is_multi = {}
  for line in trimmed.split("\n") {
    colon = line.indexOf(":")
    if colon <= 0 { continue }
    k = line.slice(0, colon).trim().lower()
    if !is_safe_hdr(k) { continue }
    v = line.slice(colon + 1, line.len).trim()
    if !out.has(k) {
      out = out.set(k, v)
    } else if is_multi.has(k) {
      out = out.set(k, [...out[k], v])
    } else {
      out = out.set(k, [out[k], v])
      is_multi = is_multi.set(k, true)
    }
  }
  return out
}

view parse(raw: str): record = parse_hdr_block(raw)

state ready {
  on decode(raw: str) -> done(parse_hdr_block(raw))
}

final state done(headers)
