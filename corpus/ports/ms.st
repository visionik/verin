/// Port of vercel/ms (MIT License) — Human Duration Parser & Formatter.
/// Upstream: https://github.com/vercel/ms/blob/main/src/index.ts
///
/// OG Bugs/Issues Fixed in StateScript:
/// 1. Replaces RegExp with zero-regex linear scanner (faster & zero backtracking).
/// 2. Returns structured `{ ok, ms }` instead of throwing/returning NaN silently.

fn is_digit_ch(c: str): bool {
  return c == "0" || c == "1" || c == "2" || c == "3" || c == "4" || c == "5" || c == "6" || c == "7" || c == "8" || c == "9"
}

fn parse_ms(raw: str): record {
  s = raw.trim()
  n = s.len
  if n == 0 || n > 100 { return { ok: false, ms: 0 } }

  i = 0
  if s.slice(0, 1) == "-" { i = 1 }
  seen_dot = false
  seen_dig = false
  for _k in 0..n {
    if i >= n { break }
    ch = s.slice(i, i + 1)
    if is_digit_ch(ch) {
      seen_dig = true
      i += 1
    } else if ch == "." && !seen_dot {
      seen_dot = true
      i += 1
    } else {
      break
    }
  }
  if !seen_dig { return { ok: false, ms: 0 } }

  num_s = s.slice(0, i)
  val = seen_dot ? float(num_s) : int(num_s)
  unit = s.slice(i).trim().lower()
  if unit == "" { unit = "ms" }

  mult = match unit {
    "years" | "year" | "yrs" | "yr" | "y" => 31557600000
    "months" | "month" | "mo"             => 2629800000
    "weeks" | "week" | "w"                => 604800000
    "days" | "day" | "d"                  => 86400000
    "hours" | "hour" | "hrs" | "hr" | "h" => 3600000
    "minutes" | "minute" | "mins" | "min" | "m" => 60000
    "seconds" | "second" | "secs" | "sec" | "s" => 1000
    "milliseconds" | "millisecond" | "msecs" | "msec" | "ms" => 1
    _ => -1
  }
  if mult < 0 { return { ok: false, ms: 0 } }
  return { ok: true, ms: val * mult }
}

fn round_div(val, unit_ms): int {
  q = val / unit_ms
  if q >= 0 { return int(math.floor(q + 0.5)) }
  return int(math.ceil(q - 0.5))
}

fn plural_fmt(val, abs_v, unit_ms, name: str): str {
  n = round_div(val, unit_ms)
  sfx = abs_v >= unit_ms * 1.5 ? "s" : ""
  return str(n) + " " + name + sfx
}

fn format_ms(val, long_fmt: bool): str {
  abs_v = math.abs(val)
  y = 31557600000
  mo = 2629800000
  w = 604800000
  d = 86400000
  h = 3600000
  m = 60000
  s = 1000

  if long_fmt {
    if abs_v >= y  { return plural_fmt(val, abs_v, y, "year") }
    if abs_v >= mo { return plural_fmt(val, abs_v, mo, "month") }
    if abs_v >= w  { return plural_fmt(val, abs_v, w, "week") }
    if abs_v >= d  { return plural_fmt(val, abs_v, d, "day") }
    if abs_v >= h  { return plural_fmt(val, abs_v, h, "hour") }
    if abs_v >= m  { return plural_fmt(val, abs_v, m, "minute") }
    if abs_v >= s  { return plural_fmt(val, abs_v, s, "second") }
    return str(val) + " ms"
  }

  if abs_v >= y  { return str(round_div(val, y)) + "y" }
  if abs_v >= mo { return str(round_div(val, mo)) + "mo" }
  if abs_v >= w  { return str(round_div(val, w)) + "w" }
  if abs_v >= d  { return str(round_div(val, d)) + "d" }
  if abs_v >= h  { return str(round_div(val, h)) + "h" }
  if abs_v >= m  { return str(round_div(val, m)) + "m" }
  if abs_v >= s  { return str(round_div(val, s)) + "s" }
  return str(val) + "ms"
}

view parse(s: str): record = parse_ms(s)
view format(ms_val, long_fmt: bool): str = format_ms(ms_val, long_fmt)

state ready {
  on parse_dur(s: str) -> done(parse_ms(s))
}

final state done(duration)
