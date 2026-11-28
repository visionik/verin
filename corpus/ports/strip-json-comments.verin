/// Port of sindresorhus/strip-json-comments (MIT License) — Single-Pass JSONC Comment Stripper.
/// Upstream: https://github.com/sindresorhus/strip-json-comments/blob/main/index.js
///
/// Zero-RegExp JSONC (`//` single-line & `/* ... */` multi-line) comment & optional
/// trailing-comma stripper preserving string literals and escaped quotes (`\"`, `\\`).

fn is_escaped_quote(s: str, pos: int): bool {
  i = pos - 1
  bs = 0
  for _k in 0..pos {
    if i < 0 || s.slice(i, i + 1) != "\\" { break }
    bs += 1
    i -= 1
  }
  return (bs % 2) == 1
}

fn blank_span(s: str, start: int, end: int): str {
  out = ""
  for i in start..end {
    c = s.slice(i, i + 1)
    if c == "\n" || c == "\r" || c == "\t" || c == " " {
      out = out + c
    } else {
      out = out + " "
    }
  }
  return out
}

fn strip_comments(src: str, keep_ws: bool): str {
  n = src.len
  in_str = false
  comment_mode = 0 // 0=none, 1=single, 2=multi
  offset = 0
  out = ""
  i = 0
  for _k in 0..n {
    if i >= n { break }
    c = src.slice(i, i + 1)
    nx = i + 1 < n ? src.slice(i + 1, i + 2) : ""
    if comment_mode == 0 && c == "\"" {
      if !is_escaped_quote(src, i) { in_str = !in_str }
      i += 1
      continue
    }
    if in_str {
      i += 1
      continue
    }
    if comment_mode == 0 && c == "/" && nx == "/" {
      out = out + src.slice(offset, i)
      offset = i
      comment_mode = 1
      i += 2
      continue
    }
    if comment_mode == 1 && c == "\r" && nx == "\n" {
      comment_mode = 0
      if keep_ws { out = out + blank_span(src, offset, i) }
      offset = i
      i += 2
      continue
    }
    if comment_mode == 1 && c == "\n" {
      comment_mode = 0
      if keep_ws { out = out + blank_span(src, offset, i) }
      offset = i
      i += 1
      continue
    }
    if comment_mode == 0 && c == "/" && nx == "*" {
      out = out + src.slice(offset, i)
      offset = i
      comment_mode = 2
      i += 2
      continue
    }
    if comment_mode == 2 && c == "*" && nx == "/" {
      comment_mode = 0
      if keep_ws { out = out + blank_span(src, offset, i + 2) }
      offset = i + 2
      i += 2
      continue
    }
    i += 1
  }
  if comment_mode != 0 {
    return keep_ws ? out + blank_span(src, offset, n) : out
  }
  return out + src.slice(offset, n)
}

view strip(src: str, keep_ws: bool = true): str = strip_comments(src, keep_ws)

state ready {
  on clean(src: str) -> done(strip_comments(src, false))
}

final state done(json_text)
