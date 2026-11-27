/// Port of `fresh` (MIT License — jshttp/fresh, Express/Connect HTTP cache freshness check).
/// RFC 7232 / RFC 7234 conditional GET/HEAD freshness evaluator (`If-None-Match`, `If-Modified-Since`,
/// `Cache-Control: no-cache`, strong/weak ETag matching `W/"..."`).
/// Zero regexes — O(N) single-pass token & Cache-Control scanner.

fn has_no_cache(cc: str): bool {
  if cc == "" { return false }
  parts = cc.split(",")
  for p in parts {
    if p.trim() == "no-cache" { return true }
  }
  return false
}

fn etag_matches_list(none_match: str, etag: str): bool {
  n = none_match.len
  start = 0
  end = 0
  w_etag = "W/" + etag
  for i in 0..n {
    c = none_match.charCode(i)
    if c == 32 {
      if start == end {
        start = i + 1
        end = i + 1
      }
    } else if c == 44 {
      tok = none_match.slice(start, end)
      if tok == etag || tok == w_etag || ("W/" + tok) == etag { return true }
      start = i + 1
      end = i + 1
    } else {
      end = i + 1
    }
  }
  tok = none_match.slice(start, end)
  return tok == etag || tok == w_etag || ("W/" + tok) == etag
}

fn month_num(m: str): int {
  return match m {
    "Jan" => 1,
    "Feb" => 2,
    "Mar" => 3,
    "Apr" => 4,
    "May" => 5,
    "Jun" => 6,
    "Jul" => 7,
    "Aug" => 8,
    "Sep" => 9,
    "Oct" => 10,
    "Nov" => 11,
    "Dec" => 12,
    _ => 0,
  }
}

/// Parses IMF-fixdate ("Wed, 21 Oct 2015 07:28:00 GMT") to comparable integer YYYYMMDDHHMMSS.
fn parse_http_date_key(d: str): int {
  // Format: "Wdy, DD Mon YYYY HH:MM:SS GMT" (len 29)
  if d.len < 25 { return -1 }
  comma = d.indexOf(",")
  if comma < 0 { return -1 }
  rest = d.slice(comma + 1).trim()
  // "DD Mon YYYY HH:MM:SS GMT"
  parts = rest.split(" ")
  if parts.len < 4 { return -1 }
  dd = parts[0]
  mon = month_num(parts[1])
  yyyy = parts[2]
  hms = parts[3]
  if mon == 0 || !dd.isInt() || !yyyy.isInt() || hms.len != 8 { return -1 }
  hh = hms.slice(0, 2)
  mi = hms.slice(3, 5)
  ss = hms.slice(6, 8)
  if !hh.isInt() || !mi.isInt() || !ss.isInt() { return -1 }
  return (((int(yyyy) * 100 + mon) * 100 + int(dd)) * 100 + int(hh)) * 10000 + int(mi) * 100 + int(ss)
}

fn is_fresh(req: record, res: record): bool {
  mod_since = req["if-modified-since"] ?? ""
  none_match = req["if-none-match"] ?? ""
  if mod_since == "" && none_match == "" { return false }
  cc = req["cache-control"] ?? ""
  if cc != "" && has_no_cache(cc) { return false }
  if none_match != "" && none_match != "*" {
    etag = res["etag"] ?? ""
    if etag == "" { return false }
    if !etag_matches_list(none_match, etag) { return false }
  }
  if mod_since != "" {
    last_mod = res["last-modified"] ?? ""
    if last_mod == "" { return false }
    lm = parse_http_date_key(last_mod)
    ms = parse_http_date_key(mod_since)
    if lm < 0 || ms < 0 || lm > ms { return false }
  }
  return true
}

view fresh(req: record, res: record): bool = is_fresh(req, res)

state ready {
  on check(req: record, res: record) -> done(is_fresh(req, res))
}

final state done(is_fresh)
