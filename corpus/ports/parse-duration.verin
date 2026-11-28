/// Port of jkroso/parse-duration (MIT License) — Human Compound Duration Parser.
/// Upstream: https://github.com/jkroso/parse-duration/blob/master/index.js
///
/// Zero-RegExp single-pass parser supporting compound durations (`"1h 20m 30s"`,
/// `"-2.5d"`, `"1_000ms"`, `"500us"`, `"2wk 3d"`) and arbitrary target unit conversion.
/// Eliminates OG regex engine overhead & catastrophic backtracking risks.

fn unit_ratio(u: str): float {
  k = u.lower()
  if k == "ns" || k == "nanosecond" || k == "nanoseconds" { return 0.000001 }
  if k == "us" || k == "µs" || k == "μs" || k == "microsecond" || k == "microseconds" { return 0.001 }
  if k == "" || k == "ms" || k == "millisecond" || k == "milliseconds" { return 1.0 }
  if k == "s" || k == "sec" || k == "secs" || k == "second" || k == "seconds" { return 1000.0 }
  if k == "m" || k == "min" || k == "mins" || k == "minute" || k == "minutes" { return 60000.0 }
  if k == "h" || k == "hr" || k == "hrs" || k == "hour" || k == "hours" { return 3600000.0 }
  if k == "d" || k == "day" || k == "days" { return 86400000.0 }
  if k == "w" || k == "wk" || k == "wks" || k == "week" || k == "weeks" { return 604800000.0 }
  if k == "b" || k == "month" || k == "months" { return 2629800000.0 }
  if k == "y" || k == "yr" || k == "yrs" || k == "year" || k == "years" { return 31557600000.0 }
  return 0.0
}

fn is_digit(ch: str): bool {
  return ch >= "0" && ch <= "9"
}

fn is_alpha(ch: str): bool {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch == "µ" || ch == "μ"
}

fn parse_dur(raw: str, fmt: str): float {
  n = raw.len
  if n == 0 { return 0.0 }
  neg = raw.slice(0, 1) == "-"
  total = 0.0
  found = false
  i = 0
  for _step in 0..n {
    if i >= n { break }
    ch = raw.slice(i, i + 1)
    if is_digit(ch) || ch == "." || ch == "-" {
      // Parse number token (stripping , and _ grouping separators)
      num_str = ""
      if ch == "-" { i += 1 }
      for _d in 0..n {
        if i >= n { break }
        c = raw.slice(i, i + 1)
        if is_digit(c) || c == "." {
          num_str = num_str + c
          i += 1
        } else if (c == "," || c == "_") && i + 1 < n && is_digit(raw.slice(i + 1, i + 2)) {
          i += 1
        } else {
          break
        }
      }
      // Skip whitespace between number and unit
      for _ws in 0..n {
        if i >= n { break }
        c = raw.slice(i, i + 1)
        if c == " " || c == "\t" { i += 1 } else { break }
      }
      // Parse unit token
      u_start = i
      for _u in 0..n {
        if i >= n { break }
        if is_alpha(raw.slice(i, i + 1)) { i += 1 } else { break }
      }
      if num_str != "" && num_str != "." {
        u = raw.slice(u_start, i)
        r = unit_ratio(u)
        if r > 0.0 {
          v = float(num_str)
          if v < 0.0 { v = 0.0 - v }
          total = total + v * r
          found = true
        }
      }
    } else {
      i += 1
    }
  }
  if !found { return 0.0 }
  div = unit_ratio(fmt)
  if div <= 0.0 { div = 1.0 }
  res = total / div
  return neg ? (0.0 - res) : res
}

view parse(raw: str, fmt: str = "ms"): float = parse_dur(raw, fmt)

state ready {
  on decode(raw: str, fmt: str) -> done(parse_dur(raw, fmt))
}

final state done(ms)
