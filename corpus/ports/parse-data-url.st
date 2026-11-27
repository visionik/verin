/// Port of TooTallNate/node-data-uri-to-buffer (MIT License) — RFC 2397 Data URI Parser & Decoder.
/// Upstream: https://github.com/TooTallNate/node-data-uri-to-buffer/blob/main/src/common.ts
///
/// Zero-RegExp RFC 2397 `data:[<mediatype>][;charset=...][;base64],<data>` parser:
/// - Extracts `{ ok, type, type_full, charset, base64, data }` with default `text/plain;charset=US-ASCII`.
/// - Decodes `;base64` payloads via native `crypto.base64Decode` and percent-encoded payloads via `.uriDecode()`.

use crypto

fn parse_data_uri(uri: str): record {
  if !uri.starts("data:") {
    return { ok: false, type: "", type_full: "", charset: "", base64: false, data: "" }
  }
  comma = uri.indexOf(",")
  if comma < 5 {
    return { ok: false, type: "", type_full: "", charset: "", base64: false, data: "" }
  }
  meta = uri.slice(5, comma)
  body = uri.slice(comma + 1, uri.len)
  parts = meta == "" ? [] : meta.split(";")
  is_b64 = false
  mtype = "text/plain"
  charset = ""
  full_parts = []
  for i in 0..parts.len {
    p = parts[i].trim()
    if p == "" { continue }
    pl = p.lower()
    if i == 0 && p.has("/") {
      mtype = pl
      full_parts = [...full_parts, p]
    } else if pl == "base64" {
      is_b64 = true
    } else if pl.starts("charset=") {
      charset = p.slice(8, p.len)
      full_parts = [...full_parts, p]
    } else {
      full_parts = [...full_parts, p]
    }
  }
  if meta == "" {
    charset = "US-ASCII"
    type_full = "text/plain;charset=US-ASCII"
  } else {
    type_full = full_parts.len > 0 ? full_parts.join(";") : mtype
  }
  decoded = is_b64 ? crypto.base64Decode(body) : (body.has("%") ? body.uriDecode() : body)
  return { ok: true, type: mtype, type_full: type_full, charset: charset, base64: is_b64, data: decoded }
}

view parse(uri: str): record = parse_data_uri(uri)

state ready {
  on decode(uri: str) -> done(parse_data_uri(uri))
}

final state done(parsed)
