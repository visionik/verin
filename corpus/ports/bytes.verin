/// Port of visionmedia/bytes.js (MIT License) — Byte Size Parser & Formatter.
/// Upstream: https://github.com/visionmedia/bytes.js/blob/master/index.js
///
/// OG Bugs/Issues Fixed in StateScript:
/// 1. OG silently fell back to `parseInt(val, 10)` on invalid units (`bytes.parse("100xyz") === 100`);
///    fixed to strictly reject unrecognized suffixes with `{ ok: false, bytes: 0 }`.
/// 2. Zero-regex linear scanner avoids RegExp overhead in both WASM and LLVM Native.

fn is_digit(c: str): bool {
  return c == "0" || c == "1" || c == "2" || c == "3" || c == "4" || c == "5" || c == "6" || c == "7" || c == "8" || c == "9"
}

fn parse_bytes(raw: str): record {
  s = raw.trim()
  n = s.len
  if n == 0 || n > 64 { return { ok: false, bytes: 0 } }
  i = 0
  first = s.slice(0, 1)
  if first == "-" || first == "+" { i = 1 }
  seen_dig = false
  seen_dot = false
  for _k in 0..n {
    if i >= n { break }
    ch = s.slice(i, i + 1)
    if is_digit(ch) {
      seen_dig = true
      i += 1
    } else if ch == "." && !seen_dot {
      seen_dot = true
      i += 1
    } else {
      break
    }
  }
  if !seen_dig { return { ok: false, bytes: 0 } }
  num_s = s.slice(0, i)
  val = seen_dot ? float(num_s) : int(num_s)
  unit = s.slice(i).trim().lower()
  if unit == "" { unit = "b" }

  mult = match unit {
    "b"  => 1
    "kb" => 1024
    "mb" => 1048576
    "gb" => 1073741824
    "tb" => 1099511627776
    "pb" => 1125899906842624
    _    => -1
  }
  if mult < 0 { return { ok: false, bytes: 0 } }
  return { ok: true, bytes: int(math.floor(val * mult)) }
}

fn fmt_fixed2(val): str {
  // Round to 2 decimal places and strip trailing .00 / 0
  neg = val < 0
  av = math.abs(val)
  scaled = int(math.floor(av * 100.0 + 0.5))
  whole = int(math.floor(scaled / 100))
  frac = scaled % 100
  pfx = neg ? "-" : ""
  if frac == 0 { return pfx + str(whole) }
  if frac % 10 == 0 { return pfx + str(whole) + "." + str(int(math.floor(frac / 10))) }
  if frac < 10 { return pfx + str(whole) + ".0" + str(frac) }
  return pfx + str(whole) + "." + str(frac)
}

fn format_bytes(val, unit_sep: str): str {
  mag = math.abs(val)
  pb = 1125899906842624
  tb = 1099511627776
  gb = 1073741824
  mb = 1048576
  kb = 1024

  if mag >= pb { return fmt_fixed2(val / pb) + unit_sep + "PB" }
  if mag >= tb { return fmt_fixed2(val / tb) + unit_sep + "TB" }
  if mag >= gb { return fmt_fixed2(val / gb) + unit_sep + "GB" }
  if mag >= mb { return fmt_fixed2(val / mb) + unit_sep + "MB" }
  if mag >= kb { return fmt_fixed2(val / kb) + unit_sep + "KB" }
  return str(int(val)) + unit_sep + "B"
}

view parse(s: str): record = parse_bytes(s)
view format(n, sep: str): str = format_bytes(n, sep)

state ready {
  on parse_size(s: str) -> done(parse_bytes(s))
}

final state done(size)
