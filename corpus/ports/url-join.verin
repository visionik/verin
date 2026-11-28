/// Port of jfromaniello/url-join (MIT License) — RFC-Aware URL Segment Joiner & Normalizer.
/// Upstream: https://github.com/jfromaniello/url-join/blob/main/lib/url-join.js
///
/// Zero-RegExp URL segment joiner:
/// - Preserves protocol double-slashes (`https://`) and `file:///` triple-slashes.
/// - Trims duplicate leading/trailing slashes between segments cleanly.
/// - Removes spurious slashes before `?`, `&`, and `#` fragments, and merges repeated
///   `?` query markers into `&`!

fn trim_leading_slashes(s: str): str {
  i = 0
  n = s.len
  for _k in 0..n {
    if i >= n || s.slice(i, i + 1) != "/" { break }
    i += 1
  }
  return i == 0 ? s : s.slice(i, n)
}

fn trim_trailing_slashes(s: str): str {
  end = s.len
  for _k in 0..s.len {
    if end <= 0 || s.slice(end - 1, end) != "/" { break }
    end -= 1
  }
  return end == s.len ? s : s.slice(0, end)
}

fn is_plain_protocol(s: str): bool {
  colon = s.indexOf(":")
  if colon <= 0 { return false }
  for i in 0..colon {
    if s.slice(i, i + 1) == "/" { return false }
  }
  for i in (colon + 1)..s.len {
    if s.slice(i, i + 1) != "/" { return false }
  }
  return true
}

fn normalize_proto_head(s: str): str {
  colon = s.indexOf(":")
  if colon <= 0 { return s }
  for i in 0..colon {
    if s.slice(i, i + 1) == "/" { return s }
  }
  scheme = s.slice(0, colon)
  j = colon + 1
  slashes = 0
  for _k in 0..s.len {
    if j < s.len && s.slice(j, j + 1) == "/" {
      slashes += 1
      j += 1
    } else {
      break
    }
  }
  if slashes == 0 { return s }
  rest = s.slice(j, s.len)
  if scheme == "file" && slashes >= 3 {
    return "file:///" + rest
  }
  return scheme + "://" + rest
}

fn join_urls(raw_parts: list): str {
  if raw_parts.len == 0 { return "" }
  parts = []
  for p in raw_parts { parts = [...parts, str(p)] }
  if parts.len > 1 && is_plain_protocol(parts[0]) {
    merged = [parts[0] + parts[1]]
    for i in 2..parts.len { merged = [...merged, parts[i]] }
    parts = merged
  }
  first = normalize_proto_head(parts[0])
  clean = []
  last = parts.len - 1
  for i in 0..parts.len {
    comp = i == 0 ? first : parts[i]
    if comp == "" { continue }
    if i > 0 { comp = trim_leading_slashes(comp) }
    if i < last {
      comp = trim_trailing_slashes(comp)
    } else if comp.ends("/") {
      comp = trim_trailing_slashes(comp) + "/"
    }
    if comp != "" { clean = [...clean, comp] }
  }
  joined = clean.join("/")
  // Strip '/' right before '?', '&', or '#' (except '#!') + convert subsequent '?' to '&'
  n = joined.len
  out = ""
  seen_q = false
  i = 0
  for _k in 0..n {
    if i >= n { break }
    c = joined.slice(i, i + 1)
    if c == "/" && i + 1 < n {
      nx = joined.slice(i + 1, i + 2)
      if nx == "?" || nx == "&" || (nx == "#" && (i + 2 >= n || joined.slice(i + 2, i + 3) != "!")) {
        i += 1
        continue
      }
    }
    if c == "?" {
      out = out + (seen_q ? "&" : "?")
      seen_q = true
    } else {
      out = out + c
    }
    i += 1
  }
  return out
}

view join(parts: list): str = join_urls(parts)

state ready {
  on build(parts: list) -> done(join_urls(parts))
}

final state done(url)
