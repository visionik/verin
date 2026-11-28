/// Port of helmetjs/content-security-policy-parser (MIT License) — W3C CSP Header Parser & Serializer.
/// Upstream: https://github.com/helmetjs/content-security-policy-parser/blob/main/src/index.ts
///
/// Zero-RegExp W3C Content-Security-Policy parser & canonical serializer:
/// - Preserves first-occurrence-wins directive semantics per W3C CSP3 §2.2.1.
/// - Lowercases directive names, trims tabs/spaces, skips empty segments, and blocks
///   prototype-polluting directive names (`__proto__`, `constructor`, `prototype`).
/// - Adds canonical `serialize(directives)` for round-trip CSP policy generation.

fn is_safe_dir(k: str): bool {
  return k != "" && k != "__proto__" && k != "constructor" && k != "prototype"
}

fn split_ws(s: str): list {
  n = s.len
  out = []
  i = 0
  for _k in 0..n {
    if i >= n { break }
    c = s.slice(i, i + 1)
    if c == " " || c == "\t" || c == "\n" || c == "\r" {
      i += 1
      continue
    }
    start = i
    for _w in 0..n {
      if i >= n { break }
      w = s.slice(i, i + 1)
      if w == " " || w == "\t" || w == "\n" || w == "\r" { break }
      i += 1
    }
    out = [...out, s.slice(start, i)]
  }
  return out
}

fn parse_csp(policy: str): record {
  out = {}
  if policy.trim() == "" { return out }
  for raw_dir in policy.split(";") {
    tokens = split_ws(raw_dir)
    if tokens.len == 0 { continue }
    name = str(tokens[0]).lower()
    if !is_safe_dir(name) || out.has(name) { continue }
    vals = []
    for i in 1..tokens.len {
      vals = [...vals, tokens[i]]
    }
    out = out.set(name, vals)
  }
  return out
}

fn serialize_csp(policy: record): str {
  parts = []
  for k in policy.keys() {
    ks = str(k)
    vs = policy[ks]
    if vs.len == 0 {
      parts = [...parts, ks]
    } else {
      parts = [...parts, ks + " " + vs.join(" ")]
    }
  }
  return parts.join("; ")
}

view parse(policy: str): record = parse_csp(policy)
view serialize(policy: record): str = serialize_csp(policy)

state ready {
  on decode(policy: str) -> done(parse_csp(policy))
}

final state done(directives)
