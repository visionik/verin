/// Port of jonschlinkert/parse-author (MIT License) — Package Author String Parser.
/// Upstream: https://github.com/jonschlinkert/parse-author/blob/master/index.js
///
/// Zero-RegExp single-pass parser for npm/package.json author strings:
/// `"Jon Schlinkert <jon@example.com> (https://github.com/jonschlinkert)"`
/// Eliminates OG's `author-regex` dependency & catastrophic backtracking risk while
/// supporting arbitrary ordering of `<email>` and `(url)` components.

fn parse_author_str(raw: str): record {
  s = raw.trim()
  if s == "" { return {} }
  n = s.len
  out = {}
  email = ""
  url = ""
  name = ""
  i = 0
  for _k in 0..n {
    if i >= n { break }
    c = s.slice(i, i + 1)
    if c == "<" {
      gt = -1
      for j in (i + 1)..n {
        if s.slice(j, j + 1) == ">" { gt = j; break }
      }
      if gt > i {
        email = s.slice(i + 1, gt).trim()
        i = gt + 1
        continue
      }
    }
    if c == "(" {
      rp = -1
      for j in (i + 1)..n {
        if s.slice(j, j + 1) == ")" { rp = j; break }
      }
      if rp > i {
        url = s.slice(i + 1, rp).trim()
        i = rp + 1
        continue
      }
    }
    name = name + c
    i += 1
  }
  nt = name.trim()
  if nt != "" { out = out.set("name", nt) }
  if email != "" { out = out.set("email", email) }
  if url != "" { out = out.set("url", url) }
  return out
}

view parse(raw: str): record = parse_author_str(raw)

state ready {
  on decode(raw: str) -> done(parse_author_str(raw))
}

final state done(author)
