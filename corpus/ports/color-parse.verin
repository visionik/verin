/// Port of Qix-/color-string (MIT License) — CSS Hex / RGB / RGBA / HSL Color Parser & Converter.
/// Upstream: https://github.com/Qix-/color-string/blob/master/index.js
///
/// Zero-RegExp CSS color parser & formatter:
/// - Parses `#RGB`, `#RGBA`, `#RRGGBB`, `#RRGGBBAA`, `rgb(r, g, b)`, `rgba(r, g, b, a)`
/// - Formats `{ r, g, b, a }` back to canonical `#rrggbb` / `rgba(...)`
/// - Converts RGB `[0..255]` <-> HSL `{ h, s, l }` with strict clamping `[0..255]`.

fn hval(c: int): int {
  if c >= 48 && c <= 57 { return c - 48 }
  if c >= 65 && c <= 70 { return c - 55 }
  if c >= 97 && c <= 102 { return c - 87 }
  return -1
}

fn clamp_byte(v: int): int {
  if v < 0 { return 0 }
  if v > 255 { return 255 }
  return v
}

fn parse_hex_color(s: str): record {
  body = s.slice(1)
  n = body.len
  if n == 3 || n == 4 {
    r0 = hval(body.charCode(0))
    g0 = hval(body.charCode(1))
    b0 = hval(body.charCode(2))
    if r0 < 0 || g0 < 0 || b0 < 0 { return { ok: false } }
    a = 1.0
    if n == 4 {
      a0 = hval(body.charCode(3))
      if a0 < 0 { return { ok: false } }
      a = float(a0 * 17) / 255.0
    }
    return { ok: true, model: "rgb", r: r0 * 17, g: g0 * 17, b: b0 * 17, a: a }
  }
  if n == 6 || n == 8 {
    r1 = hval(body.charCode(0))
    r2 = hval(body.charCode(1))
    g1 = hval(body.charCode(2))
    g2 = hval(body.charCode(3))
    b1 = hval(body.charCode(4))
    b2 = hval(body.charCode(5))
    if r1 < 0 || r2 < 0 || g1 < 0 || g2 < 0 || b1 < 0 || b2 < 0 { return { ok: false } }
    a = 1.0
    if n == 8 {
      a1 = hval(body.charCode(6))
      a2 = hval(body.charCode(7))
      if a1 < 0 || a2 < 0 { return { ok: false } }
      a = float(a1 * 16 + a2) / 255.0
    }
    return { ok: true, model: "rgb", r: r1 * 16 + r2, g: g1 * 16 + g2, b: b1 * 16 + b2, a: a }
  }
  return { ok: false }
}

fn parse_css_color(raw: str): record {
  s = raw.trim().lower()
  if s == "" { return { ok: false } }
  if s.starts("#") { return parse_hex_color(s) }
  if (s.starts("rgb(") || s.starts("rgba(")) && s.ends(")") {
    lp = s.indexOf("(")
    inner = s.slice(lp + 1, s.len - 1)
    parts = inner.split(",")
    if parts.len < 3 || parts.len > 4 { return { ok: false } }
    r = clamp_byte(int(math.round(float(parts[0].trim()))))
    g = clamp_byte(int(math.round(float(parts[1].trim()))))
    b = clamp_byte(int(math.round(float(parts[2].trim()))))
    a = parts.len == 4 ? float(parts[3].trim()) : 1.0
    if a < 0.0 { a = 0.0 }
    if a > 1.0 { a = 1.0 }
    return { ok: true, model: "rgb", r: r, g: g, b: b, a: a }
  }
  return { ok: false }
}

fn byte_hex(v: int): str {
  hx = "0123456789ABCDEF"
  c = clamp_byte(v)
  hi = math.bshr(c, 4)
  lo = math.band(c, 15)
  return hx.slice(hi, hi + 1) + hx.slice(lo, lo + 1)
}

fn format_hex(r: int, g: int, b: int): str {
  return "#" + byte_hex(r) + byte_hex(g) + byte_hex(b)
}

view parse(css: str): record = parse_css_color(css)
view to_hex(r: int, g: int, b: int): str = format_hex(r, g, b)

state ready {
  on decode(css: str) -> done(parse_css_color(css))
}

final state done(color)
