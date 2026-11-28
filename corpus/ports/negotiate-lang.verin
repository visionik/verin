/// Port of jshttp/negotiator Accept-Language (MIT License) — RFC 7231 / BCP-47 Language Negotiator.
/// Upstream: https://github.com/jshttp/negotiator/blob/master/lib/language.js
///
/// Zero-RegExp BCP-47 `Accept-Language` parser and specificity-ranked matcher:
/// - Parses language tags + subtags (`en-GB`, `zh-Hant-TW`) and `;q=` weights.
/// - Implements exact 3-tier specificity (`4` exact, `2` accepted-prefix, `1` provided-prefix,
///   `0` wildcard `*`) and ranks server-provided locales deterministically.

fn parse_lang_tag(raw: str, idx: int): record {
  seg = raw.trim()
  if seg == "" { return { ok: false, full: "", prefix: "", q: 0.0, o: idx } }
  parts = seg.split(";")
  tag = parts[0].trim()
  if tag == "" { return { ok: false, full: "", prefix: "", q: 0.0, o: idx } }
  low = tag.lower()
  dash = low.indexOf("-")
  pref = dash >= 0 ? low.slice(0, dash) : low
  q = 1.0
  for j in 1..parts.len {
    p = parts[j].trim()
    eq = p.indexOf("=")
    if eq > 0 && p.slice(0, eq).trim().lower() == "q" {
      q = float(p.slice(eq + 1, p.len).trim())
      break
    }
  }
  return { ok: true, full: low, prefix: pref, q: q, o: idx }
}

fn parse_accept_lang(accept: str): list {
  src = accept.trim() == "" ? "*" : accept
  out = []
  idx = 0
  for raw in src.split(",") {
    t = parse_lang_tag(raw, idx)
    if t.ok {
      out = [...out, t]
      idx += 1
    }
  }
  return out
}

fn lang_priority(lang: str, accepted: list, pidx: int): record {
  p = parse_lang_tag(lang, pidx)
  if !p.ok { return { lang: lang, q: 0.0, s: 0, o: -1, i: pidx } }
  best_s = 0
  best_q = 0.0
  best_o = -1
  for a in accepted {
    s = -1
    if a.full == p.full {
      s = 4
    } else if a.prefix == p.full {
      s = 2
    } else if a.full == p.prefix {
      s = 1
    } else if a.full == "*" {
      s = 0
    }
    if s < 0 { continue }
    better = false
    if best_o < 0 {
      better = true
    } else if s > best_s {
      better = true
    } else if s == best_s && a.q > best_q {
      better = true
    } else if s == best_s && a.q == best_q && a.o < best_o {
      better = true
    }
    if better {
      best_s = s
      best_q = a.q
      best_o = a.o
    }
  }
  return { lang: lang, q: best_q, s: best_s, o: best_o, i: pidx }
}

fn lang_better(a: record, b: record): bool {
  if a.q != b.q { return a.q > b.q }
  if a.s != b.s { return a.s > b.s }
  if a.o != b.o { return a.o < b.o }
  return a.i < b.i
}

fn preferred_languages(accept: str, provided: list): list {
  accepted = parse_accept_lang(accept)
  scored = []
  for idx in 0..provided.len {
    pr = lang_priority(str(provided[idx]), accepted, idx)
    if pr.q > 0.0 && pr.o >= 0 {
      inserted = false
      next = []
      for cur in scored {
        if !inserted && lang_better(pr, cur) {
          next = [...next, pr]
          inserted = true
        }
        next = [...next, cur]
      }
      if !inserted { next = [...next, pr] }
      scored = next
    }
  }
  res = []
  for s in scored { res = [...res, s.lang] }
  return res
}

view preferred(accept: str, provided: list): list = preferred_languages(accept, provided)
view best(accept: str, provided: list): str {
  r = preferred_languages(accept, provided)
  return r.len > 0 ? str(r[0]) : ""
}

state ready {
  on negotiate(accept: str, provided: list) -> done(preferred_languages(accept, provided))
}

final state done(languages)
