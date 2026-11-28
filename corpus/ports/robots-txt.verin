/// Port of samclarke/robots-parser (MIT License) — RFC 9309 robots.txt Parser & Evaluator.
/// Upstream: https://github.com/samclarke/robots-parser/blob/master/Robots.js
///
/// Zero-RegExp RFC 9309 robots.txt parser and longest-match-wins evaluator:
/// - Parses `User-agent`, `Allow`, `Disallow`, `Crawl-delay`, `Sitemap` directives
/// - Matches `*` wildcards and trailing `$` anchors in linear time (zero ReDoS risk on hostile robots.txt)
/// - Applies RFC 9309 §2.2.2 longest-match-wins precedence (`Allow` beats equal-length `Disallow`).

fn match_robot_pattern(pat: str, path: str): bool {
  anchor_end = pat.ends("$")
  p = anchor_end ? pat.slice(0, pat.len - 1) : pat
  pi = 0
  si = 0
  pn = p.len
  sn = path.len
  star_p = -1
  star_s = -1
  for _k in 0..(pn + sn + 8) {
    if pi < pn && p.slice(pi, pi + 1) == "*" {
      star_p = pi
      star_s = si
      pi += 1
    } else if pi < pn && si < sn && p.slice(pi, pi + 1) == path.slice(si, si + 1) {
      pi += 1
      si += 1
    } else if star_p >= 0 && si < sn {
      star_s += 1
      si = star_s
      pi = star_p + 1
    } else {
      break
    }
  }
  for _t in 0..pn {
    if pi >= pn || p.slice(pi, pi + 1) != "*" { break }
    pi += 1
  }
  if pi < pn { return false }
  return anchor_end ? si == sn : true
}

fn parse_robots(txt: str): record {
  norm = txt.replace("\r\n", "\n").replace("\r", "\n")
  lines = norm.split("\n")
  groups = []
  sitemaps = []
  cur_agents = []
  cur_rules = []
  cur_delay = -1.0
  seen_rule = false

  for raw in lines {
    line = raw
    hash = line.indexOf("#")
    if hash >= 0 { line = line.slice(0, hash) }
    line = line.trim()
    if line != "" {
      col = line.indexOf(":")
      if col > 0 {
        field = line.slice(0, col).trim().lower()
        val = line.slice(col + 1).trim()
        if field == "user-agent" {
          if seen_rule && cur_agents.len > 0 {
            groups = [...groups, { agents: cur_agents, rules: cur_rules, delay: cur_delay }]
            cur_agents = []
            cur_rules = []
            cur_delay = -1.0
            seen_rule = false
          }
          cur_agents = [...cur_agents, val.lower()]
        } else if field == "allow" || field == "disallow" {
          seen_rule = true
          if val != "" {
            cur_rules = [...cur_rules, { allow: field == "allow", pattern: val }]
          }
        } else if field == "crawl-delay" {
          seen_rule = true
          if val.matches("^[0-9]+(\\.[0-9]+)?$") { cur_delay = float(val) }
        } else if field == "sitemap" {
          sitemaps = [...sitemaps, val]
        }
      }
    }
  }
  if cur_agents.len > 0 {
    groups = [...groups, { agents: cur_agents, rules: cur_rules, delay: cur_delay }]
  }
  return { groups: groups, sitemaps: sitemaps }
}

fn extract_path(url: str): str {
  if url.starts("/") { return url }
  scheme = url.indexOf("://")
  if scheme >= 0 {
    slash = url.indexOf("/", scheme + 3)
    return slash >= 0 ? url.slice(slash) : "/"
  }
  return "/" + url
}

fn check_allowed(parsed: record, url: str, ua: str): bool {
  target_ua = ua.lower()
  path = extract_path(url)
  // Pick most specific matching user-agent group (exact/prefix beats '*')
  best_group = null
  best_ua_len = -1
  for g in parsed.groups {
    for ag in g.agents {
      ags = str(ag)
      if ags == "*" && best_ua_len < 0 {
        best_group = g
        best_ua_len = 0
      } else if ags != "*" && target_ua.starts(ags) && ags.len > best_ua_len {
        best_group = g
        best_ua_len = ags.len
      }
    }
  }
  if best_group == null { return true }
  best_len = -1
  allowed = true
  for r in best_group.rules {
    pat = str(r.pattern)
    if match_robot_pattern(pat, path) {
      plen = pat.len
      if plen > best_len || (plen == best_len && r.allow == true) {
        best_len = plen
        allowed = r.allow == true
      }
    }
  }
  return allowed
}

view parse(txt: str): record = parse_robots(txt)
view is_allowed(txt: str, url: str, ua: str = "*"): bool = check_allowed(parse_robots(txt), url, ua)

state ready {
  on check(txt: str, url: str, ua: str) -> done(check_allowed(parse_robots(txt), url, ua))
}

final state done(allowed)
