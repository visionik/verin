/// Port of hustcc/timeago.js (MIT License) — Human Relative Time Formatter.
/// Upstream: https://github.com/hustcc/timeago.js/blob/master/src/utils/date.ts
///
/// Formats elapsed or future second deltas into natural English phrases:
/// - Handles past (`"just now"`, `"1 minute ago"`, `"5 minutes ago"`, `"3 days ago"`, `"2 years ago"`)
/// - Handles future (`"right now"`, `"in 1 minute"`, `"in 5 minutes"`, `"in 3 days"`, `"in 2 years"`)
/// - Pure integer division with zero Date/Intl allocation overhead.

fn format_timeago(diff_sec: float): str {
  is_future = diff_sec < 0.0
  sec = int(math.floor(is_future ? -diff_sec : diff_sec))
  if sec < 10 {
    return is_future ? "right now" : "just now"
  }
  if sec < 60 {
    return is_future ? "in " + str(sec) + " seconds" : str(sec) + " seconds ago"
  }
  mins = int(math.floor(sec / 60))
  if mins < 60 {
    if mins == 1 { return is_future ? "in 1 minute" : "1 minute ago" }
    return is_future ? "in " + str(mins) + " minutes" : str(mins) + " minutes ago"
  }
  hrs = int(math.floor(mins / 60))
  if hrs < 24 {
    if hrs == 1 { return is_future ? "in 1 hour" : "1 hour ago" }
    return is_future ? "in " + str(hrs) + " hours" : str(hrs) + " hours ago"
  }
  days = int(math.floor(hrs / 24))
  if days < 7 {
    if days == 1 { return is_future ? "in 1 day" : "1 day ago" }
    return is_future ? "in " + str(days) + " days" : str(days) + " days ago"
  }
  weeks = int(math.floor(days / 7))
  if days < 30 {
    if weeks == 1 { return is_future ? "in 1 week" : "1 week ago" }
    return is_future ? "in " + str(weeks) + " weeks" : str(weeks) + " weeks ago"
  }
  months = int(math.floor(days / 30))
  if days < 365 {
    if months == 1 { return is_future ? "in 1 month" : "1 month ago" }
    return is_future ? "in " + str(months) + " months" : str(months) + " months ago"
  }
  years = int(math.floor(days / 365))
  if years == 1 { return is_future ? "in 1 year" : "1 year ago" }
  return is_future ? "in " + str(years) + " years" : str(years) + " years ago"
}

view format(diff_sec: float): str = format_timeago(diff_sec)
view between(target_ms: float, now_ms: float): str = format_timeago((now_ms - target_ms) / 1000.0)

state ready {
  on render(diff_sec: float) -> done(format_timeago(diff_sec))
}

final state done(label)
