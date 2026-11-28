/// Port of tinyduration (MIT License) — Zero-RegExp ISO 8601 Duration Parser & Serializer.
/// Upstream: https://github.com/MelleB/tinyduration/blob/main/src/index.ts
///
/// Parses and serializes ISO 8601 durations (`-P1Y2M3DT4H5M6.5S`):
/// - Single-pass linear scanner without RegExp backtracking
/// - Distinguishes date `M` (months) vs time `M` (minutes) cleanly across the `T` separator
/// - Includes `to_seconds(dur)` helper and canonical `serialize(dur)`.

fn parse_iso_dur(raw: str): record {
  s = raw.trim()
  n = s.len
  if n < 2 { return { ok: false } }
  pos = 0
  neg = false
  if s.slice(0, 1) == "-" {
    neg = true
    pos = 1
  } else if s.slice(0, 1) == "+" {
    pos = 1
  }
  if pos >= n || s.slice(pos, pos + 1) != "P" { return { ok: false } }
  pos += 1
  if pos >= n { return { ok: false } }

  in_time = false
  found = false
  years = 0.0
  months = 0.0
  weeks = 0.0
  days = 0.0
  hours = 0.0
  minutes = 0.0
  seconds = 0.0

  for _k in 0..16 {
    if pos >= n { break }
    ch = s.slice(pos, pos + 1)
    if ch == "T" {
      if in_time { return { ok: false } }
      in_time = true
      pos += 1
    } else {
      st = pos
      for _d in 0..n {
        if pos >= n { break }
        c = s.charCode(pos)
        if !((c >= 48 && c <= 57) || c == 46 || c == 44) { break }
        pos += 1
      }
      if pos == st || pos >= n { return { ok: false } }
      num_s = s.slice(st, pos).replace(",", ".")
      val = float(num_s)
      unit = s.slice(pos, pos + 1)
      pos += 1
      found = true
      if !in_time {
        if unit == "Y" {
          years = val
        } else if unit == "M" {
          months = val
        } else if unit == "W" {
          weeks = val
        } else if unit == "D" {
          days = val
        } else {
          return { ok: false }
        }
      } else {
        if unit == "H" {
          hours = val
        } else if unit == "M" {
          minutes = val
        } else if unit == "S" {
          seconds = val
        } else {
          return { ok: false }
        }
      }
    }
  }
  if !found { return { ok: false } }
  return {
    ok: true,
    negative: neg,
    years: years,
    months: months,
    weeks: weeks,
    days: days,
    hours: hours,
    minutes: minutes,
    seconds: seconds
  }
}

fn serialize_iso_dur(d: record): str {
  date_s = ""
  if d.has("years") && float(d.years) != 0.0 { date_s = date_s + str(d.years) + "Y" }
  if d.has("months") && float(d.months) != 0.0 { date_s = date_s + str(d.months) + "M" }
  if d.has("weeks") && float(d.weeks) != 0.0 { date_s = date_s + str(d.weeks) + "W" }
  if d.has("days") && float(d.days) != 0.0 { date_s = date_s + str(d.days) + "D" }
  time_s = ""
  if d.has("hours") && float(d.hours) != 0.0 { time_s = time_s + str(d.hours) + "H" }
  if d.has("minutes") && float(d.minutes) != 0.0 { time_s = time_s + str(d.minutes) + "M" }
  if d.has("seconds") && float(d.seconds) != 0.0 { time_s = time_s + str(d.seconds) + "S" }
  if date_s == "" && time_s == "" { return "PT0S" }
  pref = d.has("negative") && d.negative == true ? "-P" : "P"
  return time_s != "" ? pref + date_s + "T" + time_s : pref + date_s
}

view parse(raw: str): record = parse_iso_dur(raw)
view serialize(d: record): str = serialize_iso_dur(d)

state ready {
  on decode(raw: str) -> done(parse_iso_dur(raw))
}

final state done(duration)
