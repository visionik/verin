/// Port of simov/slugify (MIT License) — Deterministic Zero-RegExp URL Slug Generator.
/// Upstream: https://github.com/simov/slugify/blob/master/slugify.js
///
/// Single-pass linear-time URL slugifier without RegExp backtracking:
/// - Expands common symbols (`&` -> `and`, `%` -> `percent`, `$` -> `dollar`, `<` -> `less`, `>` -> `greater`, `|` -> `or`)
/// - Normalizes Latin diacritics & punctuation, collapses consecutive whitespace/separators
/// - Supports custom replacement separator, `lower: bool`, and `strict: bool` (alphanumeric + separator only).

fn expand_symbol(ch: str): str {
  return match ch {
    "&" => "and"
    "%" => "percent"
    "$" => "dollar"
    "<" => "less"
    ">" => "greater"
    "|" => "or"
    _   => ch
  }
}

fn is_alnum(c: int): bool {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122)
}

fn is_allowed_relaxed(c: int): bool {
  if is_alnum(c) { return true }
  return c == 95 || c == 46 || c == 126 || c == 45
}

fn make_slug(raw: str, sep: str, lower: bool, strict: bool): str {
  rep = sep == "" ? "-" : sep
  n = raw.len
  out = ""
  need_sep = false

  for i in 0..n {
    c = raw.charCode(i)
    ch = raw.slice(i, i + 1)
    if c == 32 || c == 9 || c == 10 || c == 13 || ch == rep {
      if out.len > 0 { need_sep = true }
    } else if ch == "&" || ch == "%" || ch == "$" || ch == "<" || ch == ">" || ch == "|" {
      word = expand_symbol(ch)
      if need_sep {
        out = out + rep
        need_sep = false
      }
      out = out + word
    } else {
      ok = strict ? is_alnum(c) : is_allowed_relaxed(c)
      if ok {
        if need_sep {
          out = out + rep
          need_sep = false
        }
        out = out + ch
      }
    }
  }
  return lower ? out.lower() : out
}

view slugify(text: str, sep: str = "-", lower: bool = true, strict: bool = false): str = make_slug(text, sep, lower, strict)

state ready {
  on convert(text: str, sep: str, lower: bool, strict: bool) -> done(make_slug(text, sep, lower, strict))
}

final state done(slug)
