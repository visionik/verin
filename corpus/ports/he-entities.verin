/// Port of mathiasbynens/he (MIT License) — HTML Named & Numeric Entity Decoder / Encoder.
/// Upstream: https://github.com/mathiasbynens/he/blob/master/he.js
///
/// Zero-RegExp single-pass HTML entity codec:
/// - `decode(s)`: decodes named entities (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;`, `&nbsp;`, `&copy;`, `&reg;`, `&mdash;`, `&ndash;`), decimal `&#N;`, and hex `&#xH;` ASCII code points
/// - `encode(s)`: escapes `&`, `<`, `>`, `"`, `'`, `` ` `` cleanly with zero-copy fast path when clean.

fn parse_dec_int(s: str): int {
  if s == "" || s.len > 7 { return -1 }
  v = 0
  for i in 0..s.len {
    c = s.charCode(i)
    if c < 48 || c > 57 { return -1 }
    v = v * 10 + (c - 48)
  }
  return v
}

fn parse_hex_int(s: str): int {
  if s == "" || s.len > 6 { return -1 }
  v = 0
  for i in 0..s.len {
    c = s.charCode(i)
    d = -1
    if c >= 48 && c <= 57 {
      d = c - 48
    } else if c >= 65 && c <= 70 {
      d = c - 55
    } else if c >= 97 && c <= 102 {
      d = c - 87
    }
    if d < 0 { return -1 }
    v = v * 16 + d
  }
  return v
}

fn ascii_char(cp: int): str {
  if cp == 9 { return "\t" }
  if cp == 10 { return "\n" }
  if cp == 13 { return "\r" }
  if cp >= 32 && cp <= 126 {
    tbl = " !\"#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~"
    return tbl.slice(cp - 32, cp - 31)
  }
  return ""
}

fn decode_named(name: str): str {
  return match name {
    "amp"   => "&"
    "lt"    => "<"
    "gt"    => ">"
    "quot"  => "\""
    "apos"  => "'"
    "nbsp"  => " "
    "copy"  => "(c)"
    "reg"   => "(r)"
    "trade" => "(tm)"
    "mdash" => "--"
    "ndash" => "-"
    "hellip" => "..."
    _       => ""
  }
}

fn decode_entities(s: str): str {
  if !s.has("&") { return s }
  n = s.len
  out = ""
  i = 0
  for _k in 0..n {
    if i >= n { break }
    amp = s.indexOf("&", i)
    if amp < 0 {
      out = out + s.slice(i)
      break
    }
    if amp > i { out = out + s.slice(i, amp) }
    semi = s.indexOf(";", amp + 1)
    if semi < 0 || semi - amp > 12 {
      out = out + "&"
      i = amp + 1
    } else {
      body = s.slice(amp + 1, semi)
      rep = ""
      if body.starts("#x") || body.starts("#X") {
        cp = parse_hex_int(body.slice(2))
        rep = ascii_char(cp)
      } else if body.starts("#") {
        cp = parse_dec_int(body.slice(1))
        rep = ascii_char(cp)
      } else {
        rep = decode_named(body)
      }
      if rep != "" {
        out = out + rep
        i = semi + 1
      } else {
        out = out + "&"
        i = amp + 1
      }
    }
  }
  return out
}

fn encode_entities(s: str): str {
  n = s.len
  if n == 0 { return s }
  first = -1
  for i in 0..n {
    c = s.charCode(i)
    if c == 34 || c == 38 || c == 39 || c == 60 || c == 62 || c == 96 {
      first = i
      break
    }
  }
  if first < 0 { return s }
  out = first > 0 ? s.slice(0, first) : ""
  last = first
  for i in first..n {
    c = s.charCode(i)
    if c == 34 || c == 38 || c == 39 || c == 60 || c == 62 || c == 96 {
      if i > last { out = out + s.slice(last, i) }
      out = out + match c {
        34 => "&#x22;"
        38 => "&#x26;"
        39 => "&#x27;"
        60 => "&#x3C;"
        62 => "&#x3E;"
        _  => "&#x60;"
      }
      last = i + 1
    }
  }
  if last < n { out = out + s.slice(last) }
  return out
}

view decode(s: str): str = decode_entities(s)
view encode(s: str): str = encode_entities(s)

state ready {
  on decode_html(s: str) -> done(decode_entities(s))
}

final state done(decoded)
