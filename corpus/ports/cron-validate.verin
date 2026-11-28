/// Port of Airfooox/cron-validator (MIT License) — Strict POSIX & Quartz Cron Validator.
/// Upstream: https://github.com/Airfooox/cron-validate/blob/master/src/index.ts
///
/// Validates 5-field POSIX (`min hr dom mon dow`) & 6-field Quartz (`sec min hr dom mon dow`) cron specs:
/// - Supports `*`, lists `,`, ranges `a-b`, steps `*/n` & `a-b/n`, and named aliases (`JAN..DEC`, `SUN..SAT`)
/// - Returns `{ valid: bool, error: str }` with exact field-level diagnostics.

fn parse_alias_or_int(raw: str, is_mon: bool, is_dow: bool): int {
  s = raw.trim().upper()
  if s.matches("^[0-9]+$") { return int(s) }
  if is_mon {
    return match s {
      "JAN" => 1
      "FEB" => 2
      "MAR" => 3
      "APR" => 4
      "MAY" => 5
      "JUN" => 6
      "JUL" => 7
      "AUG" => 8
      "SEP" => 9
      "OCT" => 10
      "NOV" => 11
      "DEC" => 12
      _     => -1
    }
  }
  if is_dow {
    return match s {
      "SUN" => 0
      "MON" => 1
      "TUE" => 2
      "WED" => 3
      "THU" => 4
      "FRI" => 5
      "SAT" => 6
      _     => -1
    }
  }
  return -1
}

fn valid_field(field: str, lo: int, hi: int, is_mon: bool, is_dow: bool): bool {
  if field == "" { return false }
  items = field.split(",")
  for item in items {
    s = str(item)
    if s == "" { return false }
    sl = s.indexOf("/")
    base = sl >= 0 ? s.slice(0, sl) : s
    if sl >= 0 {
      step_s = s.slice(sl + 1)
      if !step_s.matches("^[0-9]+$") { return false }
      step = int(step_s)
      if step <= 0 || step > hi { return false }
    }
    if base != "*" {
      dash = base.indexOf("-")
      if dash >= 0 {
        a = parse_alias_or_int(base.slice(0, dash), is_mon, is_dow)
        b = parse_alias_or_int(base.slice(dash + 1), is_mon, is_dow)
        if a < lo || a > hi || b < lo || b > hi || a > b { return false }
      } else {
        v = parse_alias_or_int(base, is_mon, is_dow)
        if v < lo || v > hi { return false }
      }
    }
  }
  return true
}

fn validate_cron(expr: str, allow_seconds: bool): record {
  raw = expr.trim()
  if raw == "" { return { valid: false, error: "empty cron expression" } }
  parts = []
  for p in raw.split(" ") {
    t = str(p).trim()
    if t != "" { parts = [...parts, t] }
  }
  if allow_seconds && parts.len == 6 {
    if !valid_field(str(parts[0]), 0, 59, false, false) { return { valid: false, error: "invalid seconds" } }
    if !valid_field(str(parts[1]), 0, 59, false, false) { return { valid: false, error: "invalid minutes" } }
    if !valid_field(str(parts[2]), 0, 23, false, false) { return { valid: false, error: "invalid hours" } }
    if !valid_field(str(parts[3]), 1, 31, false, false) { return { valid: false, error: "invalid day-of-month" } }
    if !valid_field(str(parts[4]), 1, 12, true, false) { return { valid: false, error: "invalid month" } }
    if !valid_field(str(parts[5]), 0, 7, false, true) { return { valid: false, error: "invalid day-of-week" } }
    return { valid: true, error: "" }
  }
  if parts.len != 5 { return { valid: false, error: "expected 5 cron fields" } }
  if !valid_field(str(parts[0]), 0, 59, false, false) { return { valid: false, error: "invalid minutes" } }
  if !valid_field(str(parts[1]), 0, 23, false, false) { return { valid: false, error: "invalid hours" } }
  if !valid_field(str(parts[2]), 1, 31, false, false) { return { valid: false, error: "invalid day-of-month" } }
  if !valid_field(str(parts[3]), 1, 12, true, false) { return { valid: false, error: "invalid month" } }
  if !valid_field(str(parts[4]), 0, 7, false, true) { return { valid: false, error: "invalid day-of-week" } }
  return { valid: true, error: "" }
}

view validate(expr: str, allow_seconds: bool = false): record = validate_cron(expr, allow_seconds)

state ready {
  on check(expr: str, allow_seconds: bool) -> done(validate_cron(expr, allow_seconds))
}

final state done(result)
