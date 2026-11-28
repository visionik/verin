/// Port of sindresorhus/pretty-ms (MIT License) — Human-Readable Millisecond Formatter.
/// Upstream: https://github.com/sindresorhus/pretty-ms/blob/main/index.js
///
/// Zero-dependency pure millisecond formatter (eliminates `parse-ms` dependency & BigInt overhead):
/// - Short mode (`"13d 8h 15m 2.5s"`), verbose mode (`"13 days 8 hours 15 minutes 2.5 seconds"`),
///   compact mode (`"13d"`), and colon notation (`"1:02:05"`).
/// - Handles negative durations, sub-second `ms` formatting, and zero (`"0ms"` / `"0 milliseconds"`).

fn plural_word(word: str, n: float): str {
  return n == 1.0 ? word : word + "s"
}

fn pad2(n: int): str {
  return n < 10 ? "0" + str(n) : str(n)
}

fn fmt_sec_1dp(sec: float): str {
  tenths = int(math.floor(sec * 10.0 + 0.000001))
  whole = int(math.floor(tenths / 10))
  frac = tenths % 10
  if frac == 0 { return str(whole) }
  return str(whole) + "." + str(frac)
}

fn push_unit(parts: list, val: int, short_u: str, long_u: str, verbose: bool, colon: bool): list {
  if val == 0 && !(colon && (parts.len > 0 || short_u == "m")) { return parts }
  if colon {
    s = parts.len > 0 ? pad2(val) : str(val)
    return [...parts, s]
  }
  s = verbose ? str(val) + " " + plural_word(long_u, float(val)) : str(val) + short_u
  return [...parts, s]
}

fn format_ms(ms: float, verbose: bool, compact: bool, colon: bool): str {
  sign = ms < 0.0 ? "-" : ""
  a = ms < 0.0 ? 0.0 - ms : ms
  if a < 1000.0 && !colon {
    r = int(math.floor(a + 0.5))
    if verbose { return sign + str(r) + " " + plural_word("millisecond", float(r)) }
    return sign + str(r) + "ms"
  }
  total_sec = int(math.floor(a / 1000.0))
  days_all = int(math.floor(total_sec / 86400))
  years = int(math.floor(days_all / 365))
  days = days_all % 365
  hours = int(math.floor((total_sec % 86400) / 3600))
  mins = int(math.floor((total_sec % 3600) / 60))
  rem_ms = a - float(days_all * 86400 + hours * 3600 + mins * 60) * 1000.0
  sec_f = rem_ms / 1000.0

  parts = []
  parts = push_unit(parts, years, "y", "year", verbose, colon)
  parts = push_unit(parts, days, "d", "day", verbose, colon)
  parts = push_unit(parts, hours, "h", "hour", verbose, colon)
  parts = push_unit(parts, mins, "m", "minute", verbose, colon)

  sec_str = compact ? str(int(math.floor(sec_f))) : fmt_sec_1dp(sec_f)
  sec_num = float(sec_str)
  if sec_num > 0.0 || colon {
    if colon {
      sec_w = int(math.floor(sec_num))
      s = parts.len > 0 && sec_w < 10 ? "0" + sec_str : sec_str
      parts = [...parts, s]
    } else {
      s = verbose ? sec_str + " " + plural_word("second", sec_num) : sec_str + "s"
      parts = [...parts, s]
    }
  }
  if parts.len == 0 {
    return sign + (verbose ? "0 milliseconds" : "0ms")
  }
  if compact && !colon {
    return sign + str(parts[0])
  }
  sep = colon ? ":" : " "
  return sign + parts.join(sep)
}

view format(ms: float, verbose: bool = false, compact: bool = false, colon: bool = false): str = format_ms(ms, verbose, compact, colon)

state ready {
  on render(ms: float) -> done(format_ms(ms, false, false, false))
}

final state done(text)
