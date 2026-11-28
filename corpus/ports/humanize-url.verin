/// Port of `humanize-url` (MIT License — sindresorhus/humanize-url@3.0.0).
/// Humanizes URLs for display: strips protocol (`http://`, `https://`, `//`), removes default ports
/// (`:80`, `:443`), strips leading `www.`, collapses duplicate path slashes, removes trailing `/`.
/// Zero dependencies (replaces OG's `normalize-url` dependency tree), single-pass O(N)!

fn humanize_url(raw: str): str {
  s = raw.trim()
  if s == "" { return "" }
  is_https = false
  if s.starts("https://") || s.starts("HTTPS://") {
    is_https = true
    s = s.slice(8)
  } else if s.starts("http://") || s.starts("HTTP://") {
    s = s.slice(7)
  } else if s.starts("//") {
    s = s.slice(2)
  }
  // Split authority from path/query/hash
  n = s.len
  sep = n
  for i in 0..n {
    c = s.charCode(i)
    if c == 47 || c == 63 || c == 35 {
      sep = i
      break
    }
  }
  auth = s.slice(0, sep)
  rest = s.slice(sep)
  // Strip userinfo@ if present? Keep userinfo if present, lowercase host, strip www. and default port
  at = auth.indexOf("@")
  userinfo = at >= 0 ? auth.slice(0, at + 1) : ""
  hostport = at >= 0 ? auth.slice(at + 1) : auth
  colon = hostport.indexOf(":")
  host = (colon >= 0 ? hostport.slice(0, colon) : hostport).lower()
  port = colon >= 0 ? hostport.slice(colon + 1) : ""
  if host.starts("www.") { host = host.slice(4) }
  if (is_https && port == "443") || (!is_https && port == "80") { port = "" }
  auth_out = userinfo + host + (port != "" ? (":" + port) : "")
  // Clean path (before ? or #)
  qh = rest.len
  for i in 0..rest.len {
    c = rest.charCode(i)
    if c == 63 || c == 35 {
      qh = i
      break
    }
  }
  path = rest.slice(0, qh)
  tail = rest.slice(qh)
  // Collapse // in path
  clean_path = ""
  prev_slash = false
  for i in 0..path.len {
    c = path.charCode(i)
    if c == 47 {
      if !prev_slash { clean_path = clean_path + "/" }
      prev_slash = true
    } else {
      clean_path = clean_path + path.slice(i, i + 1)
      prev_slash = false
    }
  }
  if clean_path.ends("/") { clean_path = clean_path.slice(0, clean_path.len - 1) }
  return auth_out + clean_path + tail
}

view humanize(url: str): str = humanize_url(url)

state ready {
  on format(url: str) -> done(humanize_url(url))
}

final state done(url)
