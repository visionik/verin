/// Port of jshttp/media-typer (MIT License) — RFC 6838 MIME Media Type Parser & Formatter.
/// Upstream: https://github.com/jshttp/media-typer/blob/master/index.js
///
/// Zero-RegExp RFC 6838 strict media type validator, parser, and formatter:
/// - Validates restricted-name tokens (1..127 chars, alphanumeric first char, RFC 6838 charset).
/// - Extracts `{ ok, type, subtype, suffix }` (e.g. `application/vnd.api+json` -> `suffix: "json"`).
/// - `format(type, subtype, suffix)` enforces strict RFC 6838 syntax on every component.

fn is_alnum(ch: str): bool {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9")
}

fn is_type_char(ch: str): bool {
  if is_alnum(ch) { return true }
  return match ch {
    "!" | "#" | "$" | "&" | "-" | "^" | "_" => true,
    _ => false,
  }
}

fn is_subtype_char(ch: str): bool {
  if is_type_char(ch) { return true }
  return ch == "." || ch == "+"
}

fn valid_type_token(s: str, allow_sub: bool): bool {
  n = s.len
  if n == 0 || n > 127 { return false }
  if !is_alnum(s.slice(0, 1)) { return false }
  for i in 1..n {
    c = s.slice(i, i + 1)
    if allow_sub {
      if !is_subtype_char(c) { return false }
    } else {
      if !is_type_char(c) { return false }
    }
  }
  return true
}

fn parse_media_type(raw: str): record {
  s = raw.trim().lower()
  slash = s.indexOf("/")
  if slash <= 0 { return { ok: false, type: "", subtype: "", suffix: "" } }
  t = s.slice(0, slash)
  rest = s.slice(slash + 1, s.len)
  if !valid_type_token(t, false) || !valid_type_token(rest, true) {
    return { ok: false, type: "", subtype: "", suffix: "" }
  }
  // Last '+' separates structured syntax suffix
  plus = -1
  for i in 0..rest.len {
    idx = rest.len - 1 - i
    if rest.slice(idx, idx + 1) == "+" { plus = idx; break }
  }
  if plus >= 0 {
    sub = rest.slice(0, plus)
    suf = rest.slice(plus + 1, rest.len)
    if !valid_type_token(sub, true) || !valid_type_token(suf, false) {
      return { ok: false, type: "", subtype: "", suffix: "" }
    }
    return { ok: true, type: t, subtype: sub, suffix: suf }
  }
  return { ok: true, type: t, subtype: rest, suffix: "" }
}

fn format_media_type(t: str, sub: str, suf: str): record {
  if !valid_type_token(t, false) || !valid_type_token(sub, true) {
    return { ok: false, media_type: "" }
  }
  if suf != "" {
    if !valid_type_token(suf, false) { return { ok: false, media_type: "" } }
    return { ok: true, media_type: t + "/" + sub + "+" + suf }
  }
  return { ok: true, media_type: t + "/" + sub }
}

view parse(raw: str): record = parse_media_type(raw)
view test_type(raw: str): bool = parse_media_type(raw).ok
view format(t: str, sub: str, suf: str = ""): record = format_media_type(t, sub, suf)

state ready {
  on decode(raw: str) -> done(parse_media_type(raw))
}

final state done(media_type)
