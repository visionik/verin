/// Port of sindresorhus/camelcase (MIT License) — Zero-RegExp Identifier Case Converter.
/// Upstream: https://github.com/sindresorhus/camelcase/blob/main/index.js
///
/// Single-pass linear-time identifier case converter:
/// - `to_camel(s)`: `"foo-bar_baz qux"` -> `"fooBarBazQux"`
/// - `to_pascal(s)`: `"foo-bar_baz"` -> `"FooBarBaz"`
/// - `to_snake(s)`: `"fooBarBaz"` -> `"foo_bar_baz"`
/// - `to_kebab(s)`: `"fooBarBaz"` -> `"foo-bar-baz"`.

fn is_upper(c: int): bool { return c >= 65 && c <= 90 }
fn is_lower(c: int): bool { return c >= 97 && c <= 122 }
fn is_digit(c: int): bool { return c >= 48 && c <= 57 }
fn is_sep(c: int): bool { return c == 45 || c == 95 || c == 46 || c == 32 || c == 9 }

fn convert_camel(raw: str, pascal: bool): str {
  s = raw.trim()
  n = s.len
  if n == 0 { return "" }
  out = ""
  cap_next = pascal
  prev_upper = false
  for i in 0..n {
    c = s.charCode(i)
    if is_sep(c) {
      if out.len > 0 { cap_next = true }
      prev_upper = false
    } else if is_upper(c) {
      ch = s.slice(i, i + 1)
      nxt_lower = i + 1 < n && is_lower(s.charCode(i + 1))
      if out.len == 0 {
        out = out + (pascal ? ch : ch.lower())
      } else if cap_next || (!prev_upper) || nxt_lower {
        out = out + ch
      } else {
        out = out + ch.lower()
      }
      cap_next = false
      prev_upper = true
    } else {
      ch = s.slice(i, i + 1)
      out = out + (cap_next ? ch.upper() : ch)
      cap_next = false
      prev_upper = false
    }
  }
  return out
}

fn convert_delim(raw: str, delim: str): str {
  s = raw.trim()
  n = s.len
  if n == 0 { return "" }
  out = ""
  prev_delim = true
  prev_lower_or_digit = false
  for i in 0..n {
    c = s.charCode(i)
    if is_sep(c) {
      if !prev_delim && out.len > 0 {
        out = out + delim
        prev_delim = true
      }
      prev_lower_or_digit = false
    } else if is_upper(c) {
      if prev_lower_or_digit && !prev_delim {
        out = out + delim
      }
      out = out + s.slice(i, i + 1).lower()
      prev_delim = false
      prev_lower_or_digit = false
    } else {
      out = out + s.slice(i, i + 1)
      prev_delim = false
      prev_lower_or_digit = is_lower(c) || is_digit(c)
    }
  }
  if out.ends(delim) { out = out.slice(0, out.len - delim.len) }
  return out
}

view to_camel(s: str): str = convert_camel(s, false)
view to_pascal(s: str): str = convert_camel(s, true)
view to_snake(s: str): str = convert_delim(s, "_")
view to_kebab(s: str): str = convert_delim(s, "-")

state ready {
  on camel(s: str) -> done(convert_camel(s, false))
}

final state done(converted)
