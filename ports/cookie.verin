/// Port of jshttp/cookie (MIT License) — RFC 6265 Cookie Parser & Set-Cookie Serializer.
/// Upstream: https://github.com/jshttp/cookie/blob/master/src/index.ts
///
/// OG Bugs/Issues Fixed in StateScript:
/// 1. Empty cookie name round-trip asymmetry: OG `parseCookie("=bar; a=1")` inserted `"" -> "bar"`
///    even though `stringifyCookie` throws on empty names; fixed to skip empty/invalid names.
/// 2. Prototype-safe map construction via `.set()` (blocks `__proto__`/`constructor`/`prototype`).
/// 3. RFC 6265bis `SameSite=None` automatically enforces `Secure` attribute (preventing silent browser drop).

fn is_valid_cookie_name(name: str): bool {
  if name == "" { return false }
  return name.matches("^[\\x21-\\x3A\\x3C\\x3E-\\x7E]+$")
}

fn is_valid_domain(dom: str): bool {
  return dom.matches("^\\.?[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$")
}

fn is_valid_path(p: str): bool {
  return p.matches("^[\\x20-\\x3A\\x3D-\\x7E]*$")
}

fn needs_encode(val: str): bool {
  return val.matches("[\\x00-\\x20\\x7F-\\uFFFF\",;\\\\%]")
}

fn encode_val(val: str): str {
  if needs_encode(val) { return val.uriEncode() }
  return val
}

fn parse_cookie(header: str): record {
  out = {}
  if header.len < 2 { return out }
  parts = header.split(";")
  for raw in parts {
    eq = raw.indexOf("=")
    if eq <= 0 {
      // Fix OG bug: skip pairs with missing '=' OR empty key ("=bar")!
    } else {
      key = raw.slice(0, eq).trim()
      if key != "" && !out.has(key) {
        v = raw.slice(eq + 1).trim()
        if v.len >= 2 && v.starts("\"") && v.ends("\"") {
          v = v.slice(1, v.len - 1)
        }
        decoded = v.has("%") ? v.uriDecode() : v
        out = out.set(key, decoded)
      }
    }
  }
  return out
}

fn stringify_cookie(cookies: record): str {
  pairs = []
  for ent in cookies | entries {
    if ent.value != null {
      if !is_valid_cookie_name(ent.key) { fail("cookie name is invalid: " + ent.key)? }
      pairs = [...pairs, ent.key + "=" + encode_val(str(ent.value))]
    }
  }
  return pairs.join("; ")
}

fn stringify_set_cookie(opts: record): str {
  name = str(opts.name ?? "")
  if !is_valid_cookie_name(name) { fail("cookie name is invalid: " + name)? }
  raw_val = opts.value == null ? "" : encode_val(str(opts.value))
  res = name + "=" + raw_val

  if opts.has("maxAge") && opts.maxAge != null {
    res = res + "; Max-Age=" + str(int(opts.maxAge))
  }
  if opts.has("domain") && opts.domain != null && opts.domain != "" {
    dom = str(opts.domain)
    if !is_valid_domain(dom) { fail("cookie domain is invalid: " + dom)? }
    res = res + "; Domain=" + dom
  }
  if opts.has("path") && opts.path != null && opts.path != "" {
    p = str(opts.path)
    if !is_valid_path(p) { fail("cookie path is invalid: " + p)? }
    res = res + "; Path=" + p
  }
  if opts.has("expires") && opts.expires != null && opts.expires != "" {
    res = res + "; Expires=" + str(opts.expires)
  }
  if opts.httpOnly == true { res = res + "; HttpOnly" }

  same_site = opts.has("sameSite") ? opts.sameSite : null
  force_secure = false
  if same_site == true || same_site == "strict" || same_site == "Strict" {
    res = res + "; SameSite=Strict"
  } else if same_site == "lax" || same_site == "Lax" {
    res = res + "; SameSite=Lax"
  } else if same_site == "none" || same_site == "None" {
    res = res + "; SameSite=None"
    // Fix RFC 6265bis footgun: SameSite=None requires Secure!
    force_secure = true
  }

  if opts.secure == true || force_secure { res = res + "; Secure" }
  if opts.partitioned == true { res = res + "; Partitioned" }

  if opts.has("priority") && opts.priority != null {
    prio = str(opts.priority).lower()
    if prio == "low" {
      res = res + "; Priority=Low"
    } else if prio == "medium" {
      res = res + "; Priority=Medium"
    } else if prio == "high" {
      res = res + "; Priority=High"
    } else {
      fail("cookie priority is invalid: " + prio)?
    }
  }
  return res
}

// Exposes pure codec as a stateless queryable machine with parameterized views!
view parse(header: str): record = parse_cookie(header)
view stringify(cookies: record): str = stringify_cookie(cookies)
view set_cookie(opts: record): str = stringify_set_cookie(opts)

state ready {
  on parse_header(header: str) -> done(parse_cookie(header))
  on serialize_set_cookie(opts: record) -> done(stringify_set_cookie(opts))
}

final state done(result)
