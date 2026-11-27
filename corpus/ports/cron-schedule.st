/// Port of P4sca1/cron-schedule (MIT License) — 5/6-Field POSIX Cron Parser & Next-Tick Scheduler.
/// Upstream: https://github.com/P4sca1/cron-schedule/blob/master/src/cron.ts
///
/// OG Bugs/Issues Fixed in StateScript:
/// 1. Strict bounded search eliminates infinite-loop risk on impossible dates (e.g. Feb 30).
/// 2. Pure integer Sakamoto weekday & Gregorian calendar math requires zero JS Date/Intl overhead
///    and compiles straight to native machine code.

fn map_month_alias(s: str): str {
  lo = s.lower()
  return match lo {
    "jan" => "1"
    "feb" => "2"
    "mar" => "3"
    "apr" => "4"
    "may" => "5"
    "jun" => "6"
    "jul" => "7"
    "aug" => "8"
    "sep" => "9"
    "oct" => "10"
    "nov" => "11"
    "dec" => "12"
    _ => lo
  }
}

fn map_dow_alias(s: str): str {
  lo = s.lower()
  return match lo {
    "sun" => "7"
    "mon" => "1"
    "tue" => "2"
    "wed" => "3"
    "thu" => "4"
    "fri" => "5"
    "sat" => "6"
    _ => lo
  }
}

fn expand_nickname(expr: str): str {
  lo = expr.trim().lower()
  return match lo {
    "@yearly"   => "0 0 1 1 *"
    "@annually" => "0 0 1 1 *"
    "@monthly"  => "0 0 1 * *"
    "@weekly"   => "0 0 * * 0"
    "@daily"    => "0 0 * * *"
    "@hourly"   => "0 * * * *"
    "@minutely" => "* * * * *"
    _ => expr.trim()
  }
}

fn parse_field_int(tok: str, kind: str, lo: int, hi: int): int {
  mapped = kind == "month" ? map_month_alias(tok) : (kind == "dow" ? map_dow_alias(tok) : tok)
  if !mapped.matches("^[0-9]+$") { return -1 }
  v = int(mapped)
  if v < lo || v > hi { return -1 }
  return v
}

fn list_contains_int(xs: list, v: int): bool {
  for x in xs {
    if x == v { return true }
  }
  return false
}

fn parse_cron_field(raw: str, kind: str, lo: int, hi: int): list {
  // Fast single-token path (covers 95% of cron fields like "*", "0", "*/15", "9-17", "mon-fri")
  if !raw.has(",") {
    if raw == "*" {
      out = []
      max_v = kind == "dow" ? 6 : hi
      for v in lo..=max_v { out = [...out, v] }
      return out
    }
    slash = raw.indexOf("/")
    base = slash >= 0 ? raw.slice(0, slash) : raw
    step = slash >= 0 ? int(raw.slice(slash + 1)) : 1
    if step < 1 { return [] }
    if base == "*" {
      out = []
      v = lo
      max_v = kind == "dow" ? 6 : hi
      for _s in 0..64 {
        if v > max_v { break }
        out = [...out, v]
        v += step
      }
      return out
    }
    dash = base.indexOf("-")
    if dash >= 0 {
      s_v = parse_field_int(base.slice(0, dash), kind, lo, hi)
      e_v = parse_field_int(base.slice(dash + 1), kind, lo, hi)
      if kind == "dow" && s_v == 7 && e_v != 7 { s_v = 0 }
      if s_v < 0 || e_v < 0 || s_v > e_v { return [] }
      out = []
      v = s_v
      for _s in 0..64 {
        if v > e_v { break }
        nv = kind == "dow" ? v % 7 : v
        if !list_contains_int(out, nv) { out = [...out, nv] }
        v += step
      }
      return out
    }
    single = parse_field_int(base, kind, lo, hi)
    if single < 0 { return [] }
    if slash < 0 {
      return [kind == "dow" ? single % 7 : single]
    }
    out = []
    v = single
    max_v = kind == "dow" ? 6 : hi
    for _s in 0..64 {
      if v > max_v { break }
      out = [...out, v]
      v += step
    }
    return out
  }

  // Multi-part comma list: deduplicate & sort
  seen = {}
  parts = raw.split(",")
  for part in parts {
    sub = parse_cron_field(part, kind, lo, hi)
    if sub.len == 0 { return [] }
    for x in sub { seen = seen.set(str(x), true) }
  }
  out = []
  max_v = kind == "dow" ? 6 : hi
  for v in lo..=max_v {
    if seen.has(str(v)) { out = [...out, v] }
  }
  return out
}

fn parse_cron(expr: str): record {
  expanded = expand_nickname(expr)
  raw_parts = expanded.split(" ")
  elems = []
  for p in raw_parts {
    if p != "" { elems = [...elems, p] }
  }
  if elems.len != 5 && elems.len != 6 {
    return { ok: false, error: "expected 5 or 6 fields" }
  }
  has_sec = elems.len == 6
  r_sec = has_sec ? elems[0] : "0"
  r_min = has_sec ? elems[1] : elems[0]
  r_hr  = has_sec ? elems[2] : elems[1]
  r_dom = has_sec ? elems[3] : elems[2]
  r_mon = has_sec ? elems[4] : elems[3]
  r_dow = has_sec ? elems[5] : elems[4]

  secs = parse_cron_field(r_sec, "sec", 0, 59)
  mins = parse_cron_field(r_min, "min", 0, 59)
  hrs  = parse_cron_field(r_hr,  "hr",  0, 23)
  doms = parse_cron_field(r_dom, "dom", 1, 31)
  mons = parse_cron_field(r_mon, "month", 1, 12)
  dows = parse_cron_field(r_dow, "dow", 0, 7)

  if secs.len == 0 || mins.len == 0 || hrs.len == 0 || mons.len == 0 || (doms.len == 0 && dows.len == 0) {
    return { ok: false, error: "invalid cron field" }
  }
  return {
    ok: true,
    seconds: secs,
    minutes: mins,
    hours: hrs,
    days: doms,
    months: mons,
    weekdays: dows
  }
}

fn is_leap_year(y: int): bool {
  return (y % 4 == 0 && y % 100 != 0) || (y % 400 == 0)
}

fn days_in_month(y: int, m: int): int {
  if m == 2 { return is_leap_year(y) ? 29 : 28 }
  if m == 4 || m == 6 || m == 9 || m == 11 { return 30 }
  return 31
}

// Sakamoto's algorithm: returns 0=Sun..6=Sat for Gregorian (y, m in 1..12, d in 1..31)
fn weekday_of(y: int, m: int, d: int): int {
  yy = m < 3 ? y - 1 : y
  t = match m {
    1  => 0
    2  => 3
    3  => 2
    4  => 5
    5  => 0
    6  => 3
    7  => 5
    8  => 1
    9  => 4
    10 => 6
    11 => 2
    _  => 4
  }
  return (yy + math.floor(yy / 4) - math.floor(yy / 100) + math.floor(yy / 400) + t + d) % 7
}

fn day_matches(c: record, y: int, m: int, d: int): bool {
  dom_r = c.days.len != 31
  dow_r = c.weekdays.len != 7
  if !dom_r && !dow_r { return true }
  dow = weekday_of(y, m, d)
  if dom_r && dow_r {
    return list_contains_int(c.days, d) || list_contains_int(c.weekdays, dow)
  }
  if dom_r { return list_contains_int(c.days, d) }
  return list_contains_int(c.weekdays, dow)
}

fn first_ge(xs: list, target: int): int {
  for x in xs {
    if x >= target { return x }
  }
  return -1
}

fn match_cron_date(c: record, y: int, m: int, d: int, hr: int, min: int, sec: int): bool {
  if !c.ok { return false }
  if !list_contains_int(c.seconds, sec) { return false }
  if !list_contains_int(c.minutes, min) { return false }
  if !list_contains_int(c.hours, hr) { return false }
  if !list_contains_int(c.months, m) { return false }
  return day_matches(c, y, m, d)
}

fn next_utc_tick(expr: str, y0: int, m0: int, d0: int, h0: int, min0: int, s0: int): record {
  c = parse_cron(expr)
  if !c.ok { return { ok: false, error: c.error } }

  // Advance by 1 second
  y = y0
  m = m0
  d = d0
  hr = h0
  min = min0
  sec = s0 + 1
  if sec >= 60 { sec = 0; min += 1 }
  if min >= 60 { min = 0; hr += 1 }
  if hr >= 24 { hr = 0; d += 1 }
  dim0 = days_in_month(y, m)
  if d > dim0 { d = 1; m += 1 }
  if m > 12 { m = 1; y += 1 }

  for _iter in 0..2000 {
    nm = first_ge(c.months, m)
    if nm < 0 {
      y += 1
      m = c.months[0]
      d = 1
      hr = c.hours[0]
      min = c.minutes[0]
      sec = c.seconds[0]
    } else if nm != m {
      m = nm
      d = 1
      hr = c.hours[0]
      min = c.minutes[0]
      sec = c.seconds[0]
    }

    dim = days_in_month(y, m)
    found_day = -1
    for cand in d..=dim {
      if day_matches(c, y, m, cand) {
        found_day = cand
        break
      }
    }
    if found_day < 0 {
      m += 1
      if m > 12 { m = 1; y += 1 }
      d = 1
      hr = c.hours[0]
      min = c.minutes[0]
      sec = c.seconds[0]
    } else {
      if found_day != d {
        d = found_day
        hr = c.hours[0]
        min = c.minutes[0]
        sec = c.seconds[0]
      }
      nh = first_ge(c.hours, hr)
      if nh < 0 {
        d += 1
        if d > dim { d = 1; m += 1; if m > 12 { m = 1; y += 1 } }
        hr = c.hours[0]
        min = c.minutes[0]
        sec = c.seconds[0]
      } else {
        if nh != hr { hr = nh; min = c.minutes[0]; sec = c.seconds[0] }
        nmin = first_ge(c.minutes, min)
        if nmin < 0 {
          hr += 1
          min = c.minutes[0]
          sec = c.seconds[0]
        } else {
          if nmin != min { min = nmin; sec = c.seconds[0] }
          nsec = first_ge(c.seconds, sec)
          if nsec < 0 {
            min += 1
            sec = c.seconds[0]
          } else {
            return { ok: true, year: y, month: m, day: d, hour: hr, minute: min, second: nsec }
          }
        }
      }
    }
  }
  return { ok: false, error: "no valid next date found" }
}

view parse(expr: str): record = parse_cron(expr)
view match_date(expr: str, y: int, m: int, d: int, hr: int, min: int, sec: int): bool = match_cron_date(parse_cron(expr), y, m, d, hr, min, sec)
view next_utc(expr: str, y: int, m: int, d: int, hr: int, min: int, sec: int): record = next_utc_tick(expr, y, m, d, hr, min, sec)

var active_expr = "0 * * * *"
var runs = 0
invariant runs >= 0

state scheduled {
  on set_expr(expr: str) {
    parsed = parse_cron(expr)
    if parsed.ok { active_expr = expr }
  }
  on tick(y: int, m: int, d: int, hr: int, min: int, sec: int) {
    if match_cron_date(parse_cron(active_expr), y, m, d, hr, min, sec) {
      runs += 1
      emit trigger(y, m, d, hr, min, sec)
    }
  }
}
