/// Port of fastify/fast-content-type-parse & jshttp/content-type (MIT License) — RFC 7231 Media-Type Codec.
/// Upstream: https://github.com/fastify/fast-content-type-parse/blob/main/index.js
///
/// Parses and formats RFC 7231 HTTP `Content-Type` headers (`type/subtype; charset=utf-8; boundary="a\"b"`):
/// - Lowercases media type & parameter names per RFC 7231 §3.1.1.1
/// - Unquotes & unescapes quoted-string parameter values
/// - Blocks `__proto__`/`constructor`/`prototype` parameter pollution & rejects invalid media types.

fn is_unsafe(k: str): bool {
  return k == "__proto__" || k == "constructor" || k == "prototype"
}

fn unquote_param(raw: str): str {
  s = raw.trim()
  if s.len >= 2 && s.starts("\"") && s.ends("\"") {
    inner = s.slice(1, s.len - 1)
    if !inner.has("\\") { return inner }
    out = ""
    i = 0
    n = inner.len
    for _k in 0..n {
      if i >= n { break }
      ch = inner.slice(i, i + 1)
      if ch == "\\" && i + 1 < n {
        out = out + inner.slice(i + 1, i + 2)
        i += 2
      } else {
        out = out + ch
        i += 1
      }
    }
    return out
  }
  return s
}

fn split_params(s: str): list {
  out = []
  n = s.len
  in_q = false
  seg_start = 0
  for i in 0..n {
    ch = s.slice(i, i + 1)
    if ch == "\"" && (i == 0 || s.slice(i - 1, i) != "\\") {
      in_q = !in_q
    } else if ch == ";" && !in_q {
      out = [...out, s.slice(seg_start, i)]
      seg_start = i + 1
    }
  }
  out = [...out, s.slice(seg_start)]
  return out
}

fn parse_content_type(header: str): record {
  raw = header.trim()
  if raw == "" { return { ok: false, error: "empty content-type" } }
  parts = split_params(raw)
  mtype = parts[0].trim().lower()
  slash = mtype.indexOf("/")
  if slash <= 0 || slash == mtype.len - 1 || mtype.has(" ") {
    return { ok: false, error: "invalid media type" }
  }
  params = {}
  for i in 1..parts.len {
    p = parts[i].trim()
    if p != "" {
      eq = p.indexOf("=")
      if eq <= 0 { return { ok: false, error: "invalid parameter" } }
      k = p.slice(0, eq).trim().lower()
      v = unquote_param(p.slice(eq + 1))
      if !is_unsafe(k) { params = params.set(k, v) }
    }
  }
  return { ok: true, type: mtype, parameters: params }
}

fn format_content_type(mtype: str, params: record): str {
  out = mtype.trim().lower()
  for ent in params | entries {
    if ent.value != null && !is_unsafe(ent.key) {
      v = str(ent.value)
      needs_q = v.has(" ") || v.has(";") || v.has("\"") || v.has("=") || v.has("/")
      fv = needs_q ? "\"" + v.replace("\\", "\\\\").replace("\"", "\\\"") + "\"" : v
      out = out + "; " + ent.key.lower() + "=" + fv
    }
  }
  return out
}

view parse(header: str): record = parse_content_type(header)
view format(mtype: str, params: record): str = format_content_type(mtype, params)

state ready {
  on parse_hdr(h: str) -> done(parse_content_type(h))
}

final state done(parsed)
