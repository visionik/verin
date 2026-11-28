/// Cron Expression to Human-Readable English Translator (MIT License).
/// Inspired by `cronstrue` (MIT) — converts 5-field POSIX cron schedules
/// (`min hour dom month dow`) into crisp human-readable English strings.

fn pad2(s: str): str {
  return s.len == 1 ? ("0" + s) : s
}

fn dow_name(n: str): str {
  return match n {
    "0" => "Sunday",
    "7" => "Sunday",
    "1" => "Monday",
    "2" => "Tuesday",
    "3" => "Wednesday",
    "4" => "Thursday",
    "5" => "Friday",
    "6" => "Saturday",
    _ => n,
  }
}

fn month_name(n: str): str {
  return match n {
    "1" => "January",
    "2" => "February",
    "3" => "March",
    "4" => "April",
    "5" => "May",
    "6" => "June",
    "7" => "July",
    "8" => "August",
    "9" => "September",
    "10" => "October",
    "11" => "November",
    "12" => "December",
    _ => n,
  }
}

fn describe_time(min: str, hr: str): str {
  if min == "*" && hr == "*" { return "Every minute" }
  if min.starts("*/") {
    step = min.slice(2)
    base = "Every " + step + " minutes"
    if hr == "*" { return base }
    if hr.indexOf("-") >= 0 {
      d = hr.indexOf("-")
      return base + ", between " + pad2(hr.slice(0, d)) + ":00 and " + pad2(hr.slice(d + 1)) + ":59"
    }
    return base + ", at hour " + hr
  }
  if hr == "*" {
    return "At minute " + min + " past every hour"
  }
  if hr.starts("*/") {
    return "At minute " + min + ", every " + hr.slice(2) + " hours"
  }
  if min.isInt() && hr.isInt() {
    return "At " + pad2(hr) + ":" + pad2(min)
  }
  return "At minute " + min + " of hour " + hr
}

fn describe_dow(dow: str): str {
  if dow == "*" || dow == "?" { return "" }
  if dow == "1-5" { return ", Monday through Friday" }
  if dow == "0,6" || dow == "6,0" { return ", on weekends" }
  if dow.indexOf("-") >= 0 {
    d = dow.indexOf("-")
    return ", " + dow_name(dow.slice(0, d)) + " through " + dow_name(dow.slice(d + 1))
  }
  if dow.indexOf(",") >= 0 {
    ps = dow.split(",")
    out = ", on "
    for i in 0..ps.len {
      if i > 0 { out = out + (i == ps.len - 1 ? " and " : ", ") }
      out = out + dow_name(ps[i])
    }
    return out
  }
  return ", only on " + dow_name(dow)
}

fn describe_cron(expr: str): str {
  raw = expr.trim()
  if raw == "@hourly" { return "At minute 00 past every hour" }
  if raw == "@daily" || raw == "@midnight" { return "At 00:00" }
  if raw == "@weekly" { return "At 00:00, only on Sunday" }
  if raw == "@monthly" { return "At 00:00, on day 1 of the month" }
  parts = raw.split(" ")
  clean = []
  for p in parts {
    if p != "" { clean = [...clean, p] }
  }
  if clean.len != 5 { return "Invalid cron expression" }
  min = clean[0]
  hr = clean[1]
  dom = clean[2]
  mon = clean[3]
  dow = clean[4]
  out = describe_time(min, hr)
  if dom != "*" && dom != "?" {
    out = out + ", on day " + dom + " of the month"
  }
  if mon != "*" {
    out = out + ", in " + month_name(mon)
  }
  out = out + describe_dow(dow)
  return out
}

view describe(expr: str): str = describe_cron(expr)

state ready {
  on translate(expr: str) -> done(describe_cron(expr))
}

final state done(description)
