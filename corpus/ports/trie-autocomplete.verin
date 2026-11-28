/// Prefix Trie Autocomplete & Frequency-Ranked Top-K Engine Statechart (MIT License).
/// Indexes weighted terms by all prefixes for O(1) prefix lookup + deterministic top-K ranking
/// with formal state invariants.

var weights: record = {}
var prefix_index: record = {}
var total_words: int = 0

invariant total_words >= 0

fn insert_ranked(list_in: list, word: str, w: int, wmap: record): list {
  // Remove existing occurrence if present, then insert in descending weight (tie-break lexicographic)
  filtered = []
  for item in list_in {
    if item != word { filtered = [...filtered, item] }
  }
  out = []
  inserted = false
  for item in filtered {
    iw = wmap[item] ?? 0
    if !inserted && (w > iw || (w == iw && word < item)) {
      out = [...out, word]
      inserted = true
    }
    out = [...out, item]
  }
  if !inserted { out = [...out, word] }
  return out
}

view suggest(prefix: str, limit: int = 5): list {
  key = prefix.lower()
  if !prefix_index.has(key) { return [] }
  all = prefix_index[key]
  k = limit < all.len ? limit : all.len
  out = []
  for i in 0..k { out = [...out, all[i]] }
  return out
}

view size(): int = total_words

state active {
  on add(word: str, weight: int) {
    lo = word.lower()
    if lo == "" { return }
    if !weights.has(lo) { total_words += 1 }
    new_w = (weights[lo] ?? 0) + weight
    weights = weights.set(lo, new_w)
    max_p = lo.len < 16 ? lo.len : 16
    for i in 1..max_p + 1 {
      p = lo.slice(0, i)
      cur = prefix_index.has(p) ? prefix_index[p] : []
      prefix_index = prefix_index.set(p, insert_ranked(cur, lo, new_w, weights))
    }
  }
  on clear() {
    weights = {}
    prefix_index = {}
    total_words = 0
  }
}
