/// Port of lukeed/qss (MIT License) — Tiny URL Query String Encoder & Decoder.
/// Upstream: https://github.com/lukeed/qss/blob/master/src/index.js
///
/// OG Bugs/Issues Fixed in StateScript:
/// 1. Values containing `=` (e.g. `token=abc=def==`) were silently truncated by OG `split('=')`;
///    fixed by splitting on the first `=` via `indexOf('=')`.
/// 2. Prototype-safe key insertion blocks `__proto__`, `constructor`, and `prototype`.
/// 3. Automatically strips an optional leading `?` if present.

fn is_unsafe_key(k: str): bool {
  return k == "__proto__" || k == "constructor" || k == "prototype"
}

fn to_value(raw: str) {
  if raw == "" { return "" }
  s = raw.has("%") ? raw.uriDecode() : raw
  if s == "false" { return false }
  if s == "true" { return true }
  if s.matches("^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$") {
    if s.has(".") { return float(s) }
    return int(s)
  }
  return s
}

fn decode_qs(raw: str): record {
  out = {}
  s = raw.starts("?") ? raw.slice(1) : raw
  if s == "" { return out }
  parts = s.split("&")
  for part in parts {
    if part != "" {
      eq = part.indexOf("=")
      k = eq >= 0 ? part.slice(0, eq) : part
      v_raw = eq >= 0 ? part.slice(eq + 1) : ""
      key = k.has("%") ? k.uriDecode() : k
      if key != "" && !is_unsafe_key(key) {
        val = to_value(v_raw)
        if out.has(key) {
          old = out[key]
          if json.encode(old).starts("[") {
            out = out.set(key, [...old, val])
          } else {
            out = out.set(key, [old, val])
          }
        } else {
          out = out.set(key, val)
        }
      }
    }
  }
  return out
}

fn encode_qs(obj: record, pfx: str): str {
  parts = []
  for ent in obj | entries {
    if ent.value != null {
      ek = ent.key.uriEncode()
      v = ent.value
      if json.encode(v).starts("[") {
        for item in v {
          parts = [...parts, ek + "=" + str(item).uriEncode()]
        }
      } else {
        parts = [...parts, ek + "=" + str(v).uriEncode()]
      }
    }
  }
  body = parts.join("&")
  if pfx != "" && body != "" { return pfx + body }
  return body
}

view decode(str_in: str): record = decode_qs(str_in)
view encode(obj: record, pfx: str): str = encode_qs(obj, pfx)

state ready {
  on decode_query(s: str) -> done(decode_qs(s))
}

final state done(query)
