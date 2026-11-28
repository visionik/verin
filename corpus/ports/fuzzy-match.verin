/// Port of myork/fuzzy (MIT License) — Fuzzy Subsequence Matcher, Scorer & Highlighter.
/// Upstream: https://github.com/myork/fuzzy/blob/master/lib/fuzzy.js
///
/// Single-pass fuzzy subsequence matcher & ranker:
/// - Matches pattern characters in order with exponential consecutive-character bonus
///   (`curr += 1 + curr`, exact match receives max score).
/// - Wraps matched characters in `pre`/`post` highlight delimiters (e.g. `<b>...</b>`).
/// - Stable score-descending `filter_list(pattern, items, pre, post)` ranking.

fn match_one(pattern: str, text: str, pre: str, post: str): record {
  p = pattern.lower()
  cmp = text.lower()
  plen = p.len
  tlen = text.len
  pidx = 0
  total = 0
  cur = 0
  rendered = ""
  for i in 0..tlen {
    ch = text.slice(i, i + 1)
    if pidx < plen && cmp.slice(i, i + 1) == p.slice(pidx, pidx + 1) {
      rendered = rendered + pre + ch + post
      pidx += 1
      cur = cur + 1 + cur
    } else {
      rendered = rendered + ch
      cur = 0
    }
    total += cur
  }
  if pidx == plen {
    score = cmp == p ? 1000000000 : total
    return { matched: true, rendered: rendered, score: score }
  }
  return { matched: false, rendered: "", score: 0 }
}

fn filter_items(pattern: str, items: list, pre: str, post: str): list {
  ranked = []
  for idx in 0..items.len {
    s = str(items[idx])
    m = match_one(pattern, s, pre, post)
    if !m.matched { continue }
    entry = { string: m.rendered, score: m.score, index: idx, original: s }
    // Stable insertion sort: score desc, then index asc
    inserted = false
    next = []
    for cur in ranked {
      if !inserted && (entry.score > cur.score || (entry.score == cur.score && entry.index < cur.index)) {
        next = [...next, entry]
        inserted = true
      }
      next = [...next, cur]
    }
    if !inserted { next = [...next, entry] }
    ranked = next
  }
  return ranked
}

view match_str(pattern: str, text: str, pre: str = "", post: str = ""): record = match_one(pattern, text, pre, post)
view filter(pattern: str, items: list, pre: str = "", post: str = ""): list = filter_items(pattern, items, pre, post)

state ready {
  on search(pattern: str, items: list) -> done(filter_items(pattern, items, "", ""))
}

final state done(results)
