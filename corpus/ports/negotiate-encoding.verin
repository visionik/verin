/// Port of jshttp/negotiator Accept-Encoding (MIT License) — RFC 7231 Encoding Negotiator.
/// Upstream: https://github.com/jshttp/negotiator/blob/master/lib/encoding.js
///
/// Zero-RegExp RFC 7231 `Accept-Encoding` parser and priority ranker:
/// - Handles q-values (`gzip;q=0.8`), wildcard `*`, case-insensitive matching, and implicit
///   `identity` encoding at minimum q-value when absent.
/// - Excludes `q=0` explicitly rejected encodings and ranks server-provided encodings by
///   `(q desc, specificity desc, accept_order asc, provided_order asc)`.

fn parse_accept_enc(accept: str): list {
  out = []
  has_id = false
  min_q = 1.0
  idx = 0
  if accept.trim() != "" {
    for raw in accept.split(",") {
      seg = raw.trim()
      if seg == "" { continue }
      parts = seg.split(";")
      enc = parts[0].trim().lower()
      if enc == "" { continue }
      q = 1.0
      for j in 1..parts.len {
        p = parts[j].trim()
        eq = p.indexOf("=")
        if eq > 0 && p.slice(0, eq).trim().lower() == "q" {
          q = float(p.slice(eq + 1, p.len).trim())
          break
        }
      }
      if enc == "identity" || enc == "*" { has_id = true }
      if q > 0.0 && q < min_q { min_q = q }
      out = [...out, { enc: enc, q: q, o: idx }]
      idx += 1
    }
  }
  if !has_id {
    out = [...out, { enc: "identity", q: min_q, o: idx }]
  }
  return out
}

fn enc_priority(enc: str, accepted: list, pidx: int): record {
  low = enc.lower()
  best_s = 0
  best_q = 0.0
  best_o = -1
  for a in accepted {
    s = -1
    if a.enc == low {
      s = 1
    } else if a.enc == "*" {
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
  return { enc: enc, q: best_q, s: best_s, o: best_o, i: pidx }
}

fn prio_better(a: record, b: record): bool {
  if a.q != b.q { return a.q > b.q }
  if a.s != b.s { return a.s > b.s }
  if a.o != b.o { return a.o < b.o }
  return a.i < b.i
}

fn preferred_encodings(accept: str, provided: list): list {
  accepted = parse_accept_enc(accept)
  scored = []
  for idx in 0..provided.len {
    p = enc_priority(str(provided[idx]), accepted, idx)
    if p.q > 0.0 && p.o >= 0 {
      // Insertion-sort descending by priority
      inserted = false
      next = []
      for cur in scored {
        if !inserted && prio_better(p, cur) {
          next = [...next, p]
          inserted = true
        }
        next = [...next, cur]
      }
      if !inserted { next = [...next, p] }
      scored = next
    }
  }
  res = []
  for s in scored { res = [...res, s.enc] }
  return res
}

view preferred(accept: str, provided: list): list = preferred_encodings(accept, provided)
view best(accept: str, provided: list): str {
  r = preferred_encodings(accept, provided)
  return r.len > 0 ? str(r[0]) : ""
}

state ready {
  on negotiate(accept: str, provided: list) -> done(preferred_encodings(accept, provided))
}

final state done(encodings)
