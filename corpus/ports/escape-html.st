/// Port of component/escape-html (MIT License) — Zero-RegExp HTML Entity Escaper & Unescaper.
/// Upstream: https://github.com/component/escape-html/blob/master/index.js
///
/// Single-pass HTML XSS sanitizer & unescaper:
/// - `escape(s)`: escapes `&`, `<`, `>`, `"`, `'` with zero-copy bailout when no special chars exist
/// - `unescape(s)`: decodes `&amp;`, `&lt;`, `&gt;`, `&quot;`, `&#39;`, `&#x27;` in a single linear pass.

fn escape_html_str(s: str): str {
  n = s.len
  if n == 0 { return s }
  first = -1
  for i in 0..n {
    c = s.charCode(i)
    if c == 34 || c == 38 || c == 39 || c == 60 || c == 62 {
      first = i
      break
    }
  }
  if first < 0 { return s }
  out = first > 0 ? s.slice(0, first) : ""
  last = first
  for i in first..n {
    c = s.charCode(i)
    if c == 34 || c == 38 || c == 39 || c == 60 || c == 62 {
      if i > last { out = out + s.slice(last, i) }
      out = out + match c {
        34 => "&quot;"
        38 => "&amp;"
        39 => "&#39;"
        60 => "&lt;"
        _  => "&gt;"
      }
      last = i + 1
    }
  }
  if last < n { out = out + s.slice(last) }
  return out
}

fn unescape_html_str(s: str): str {
  if !s.has("&") { return s }
  return s.replace("&quot;", "\"").replace("&#39;", "'").replace("&#x27;", "'").replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&")
}

view escape(s: str): str = escape_html_str(s)
view unescape(s: str): str = unescape_html_str(s)

state ready {
  on sanitize(s: str) -> done(escape_html_str(s))
}

final state done(html)
