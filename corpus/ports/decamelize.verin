/// Port of sindresorhus/decamelize (MIT License) — Zero-RegExp Acronym-Aware Decamelizer.
/// Upstream: https://github.com/sindresorhus/decamelize/blob/main/index.js
///
/// Single-pass camelCase / PascalCase / acronym -> `snake_case` (or custom separator):
/// - Eliminates OG's 4 Unicode lookbehind/lookahead regex passes (`(?<![\p{Lu}\d])...`)
///   with a single O(n) character scanner!
/// - Handles acronym boundaries (`XMLHttpRequest` -> `xml_http_request`) and optional
///   `preserve_upper` mode (`dataForUSACounties` -> `data_for_USA_counties`).

fn is_upper(c: str): bool {
  return c >= "A" && c <= "Z"
}

fn is_lower(c: str): bool {
  return c >= "a" && c <= "z"
}

fn is_digit(c: str): bool {
  return c >= "0" && c <= "9"
}

fn decamelize_str(text: str, sep: str, preserve_upper: bool): str {
  n = text.len
  if n < 2 { return preserve_upper ? text : text.lower() }
  out = ""
  for i in 0..n {
    c = text.slice(i, i + 1)
    prev = i > 0 ? text.slice(i - 1, i) : ""
    next = i + 1 < n ? text.slice(i + 1, i + 2) : ""
    if is_upper(c) {
      if i > 0 && (is_lower(prev) || is_digit(prev)) {
        out = out + sep
      } else if i > 0 && is_upper(prev) && i + 1 < n && is_lower(next) {
        out = out + sep
      }
      if preserve_upper {
        is_run = (i > 0 && is_upper(prev)) || (i + 1 < n && is_upper(next) && !(i + 2 < n && is_lower(text.slice(i + 2, i + 3)) && !(i > 0 && is_upper(prev))))
        // Keep uppercase if part of >=2 consecutive uppercase letters not starting a CamelWord
        prev_u = i > 0 && is_upper(prev)
        next_u = i + 1 < n && is_upper(next)
        if prev_u && !(i + 1 < n && is_lower(next)) {
          out = out + c
        } else if next_u && !prev_u {
          out = out + c
        } else {
          out = out + c.lower()
        }
      } else {
        out = out + c.lower()
      }
    } else {
      out = out + c
    }
  }
  return out
}

view convert(text: str, sep: str = "_", preserve_upper: bool = false): str = decamelize_str(text, sep, preserve_upper)

state ready {
  on transform(text: str) -> done(decamelize_str(text, "_", false))
}

final state done(result)
