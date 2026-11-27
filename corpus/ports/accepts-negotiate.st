/// Port of jshttp/negotiator (MIT License) — RFC 7231 HTTP `Accept` Content Negotiator.
/// Upstream: https://github.com/jshttp/negotiator/blob/master/lib/mediaType.js
///
/// Parses RFC 7231 `Accept` headers with quality values (`q=0.0..1.0`) & specificity ranking
/// (`text/html` > `text/*` > `*/*`), returning the highest-priority supported media type.

fn parse_accept_entry(raw: str, idx: int): record {
  parts = raw.split(";")
  mt = parts[0].trim().lower()
  slash = mt.indexOf("/")
  if slash <= 0 { return { ok: false } }
  t_main = mt.slice(0, slash).trim()
  t_sub = mt.slice(slash + 1).trim()
  q = 1.0
  for i in 1..parts.len {
    p = parts[i].trim()
    eq = p.indexOf("=")
    if eq > 0 && p.slice(0, eq).trim().lower() == "q" {
      qv = float(p.slice(eq + 1).trim())
      if qv >= 0.0 && qv <= 1.0 { q = qv }
    }
  }
  spec = (t_main == "*" ? 0 : 2) + (t_sub == "*" ? 0 : 1)
  return { ok: true, full: t_main + "/" + t_sub, main: t_main, sub: t_sub, q: q, spec: spec, idx: idx }
}

fn score_match(avail: str, specs: list): record {
  al = avail.trim().lower()
  sl = al.indexOf("/")
  if sl <= 0 { return { q: 0.0, spec: -1, idx: 9999 } }
  am = al.slice(0, sl)
  asub = al.slice(sl + 1)
  best_q = 0.0
  best_spec = -1
  best_idx = 9999

  for sp in specs {
    matched = (sp.main == "*" || sp.main == am) && (sp.sub == "*" || sp.sub == asub)
    if matched {
      if sp.spec > best_spec || (sp.spec == best_spec && sp.q > best_q) {
        best_spec = sp.spec
        best_q = sp.q
        best_idx = sp.idx
      }
    }
  }
  return { q: best_q, spec: best_spec, idx: best_idx }
}

fn negotiate_media(accept_hdr: str, available: list): list {
  hdr = accept_hdr.trim()
  if hdr == "" { return available }
  raw_parts = hdr.split(",")
  specs = []
  idx = 0
  for rp in raw_parts {
    e = parse_accept_entry(rp, idx)
    if e.ok {
      specs = [...specs, e]
      idx += 1
    }
  }

  // Rank available types by (q desc, spec desc, client_idx asc) via insertion sort
  ranked = []
  for av in available {
    sc = score_match(str(av), specs)
    if sc.q > 0.0 {
      ranked = [...ranked, { media: str(av), q: sc.q, spec: sc.spec, idx: sc.idx }]
    }
  }

  // Selection sort ranked list (small N, zero extra allocations)
  out = []
  used = {}
  for _pass in 0..ranked.len {
    best_i = -1
    best_q = -1.0
    best_spec = -1
    best_idx = 99999
    for i in 0..ranked.len {
      if !used.has(str(i)) {
        cur = ranked[i]
        better = cur.q > best_q || (cur.q == best_q && cur.spec > best_spec) || (cur.q == best_q && cur.spec == best_spec && cur.idx < best_idx)
        if better {
          best_i = i
          best_q = cur.q
          best_spec = cur.spec
          best_idx = cur.idx
        }
      }
    }
    if best_i < 0 { break }
    used = used.set(str(best_i), true)
    out = [...out, ranked[best_i].media]
  }
  return out
}

view media_types(accept_hdr: str, available: list): list = negotiate_media(accept_hdr, available)

state ready {
  on negotiate(hdr: str, avail: list) -> done(negotiate_media(hdr, avail))
}

final state done(ranked)
