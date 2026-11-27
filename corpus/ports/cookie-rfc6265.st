/// Port of jshttp/cookie (MIT License) — RFC 6265 HTTP Cookie Parser & Serializer.
/// Upstream: https://github.com/jshttp/cookie/blob/master/src/index.ts
///
/// Zero-RegExp RFC 6265 `Cookie` request header parser & `Set-Cookie` serializer:
/// - First-occurrence-wins semantics matching jshttp/cookie v1.0.2 & RFC 6265.
/// - Safe URI decoding (skips decode when no `%`, preserves malformed escapes verbatim).
/// - Prototype-pollution immune (`__proto__`/`constructor`/`prototype` rejected) and strict
///   RFC 6265 token validation on `serialize(name, val, opts)` preventing header injection (`\r\n`, `;`).

fn is_safe_cookie_key(k: str): bool {
  return k != "" && k != "__proto__" && k != "constructor" && k != "prototype"
}

fn is_valid_token(s: str): bool {
  if s == "" { return false }
  for i in 0..s.len {
    c = s.slice(i, i + 1)
    if c < "!" || c > "~" || c == ";" || c == "=" || c == "," || c == "\"" || c == "\\" {
      return false
    }
  }
  return true
}

fn parse_cookie(header: str): record {
  out = {}
  if header.len < 2 { return out }
  for pair in header.split(";") {
    eq = pair.indexOf("=")
    if eq <= 0 { continue }
    k = pair.slice(0, eq).trim()
    if !is_safe_cookie_key(k) || out.has(k) { continue }
    v = pair.slice(eq + 1, pair.len).trim()
    if v.len >= 2 && v.starts("\"") && v.ends("\"") {
      v = v.slice(1, v.len - 1)
    }
    if v.has("%") { v = v.uriDecode() }
    out = out.set(k, v)
  }
  return out
}

fn serialize_cookie(name: str, val: str, opts: record): record {
  if !is_valid_token(name) { return { ok: false, header: "", error: "invalid cookie name" } }
  enc_v = val.uriEncode()
  out = name + "=" + enc_v
  if opts.has("maxAge") && opts.maxAge != null {
    out = out + "; Max-Age=" + str(int(opts.maxAge))
  }
  if opts.has("domain") && str(opts.domain) != "" {
    dom = str(opts.domain)
    if dom.has(";") || dom.has("\r") || dom.has("\n") { return { ok: false, header: "", error: "invalid domain" } }
    out = out + "; Domain=" + dom
  }
  if opts.has("path") && str(opts.path) != "" {
    pth = str(opts.path)
    if pth.has(";") || pth.has("\r") || pth.has("\n") { return { ok: false, header: "", error: "invalid path" } }
    out = out + "; Path=" + pth
  }
  if opts.has("httpOnly") && opts.httpOnly == true {
    out = out + "; HttpOnly"
  }
  if opts.has("secure") && opts.secure == true {
    out = out + "; Secure"
  }
  if opts.has("partitioned") && opts.partitioned == true {
    out = out + "; Partitioned"
  }
  if opts.has("sameSite") && opts.sameSite != null {
    ss = str(opts.sameSite).lower()
    if ss == "strict" || ss == "true" {
      out = out + "; SameSite=Strict"
    } else if ss == "lax" {
      out = out + "; SameSite=Lax"
    } else if ss == "none" {
      out = out + "; SameSite=None"
    }
  }
  return { ok: true, header: out, error: "" }
}

view parse(header: str): record = parse_cookie(header)
view serialize(name: str, val: str, opts: record = {}): record = serialize_cookie(name, val, opts)

state ready {
  on decode(header: str) -> done(parse_cookie(header))
}

final state done(cookies)
