/// Port of Closed-Interval Merger, Gap Finder & Binary-Search Point Query Engine (MIT License).
/// Spec: Classic computational geometry / calendar / IP-range interval algebra.
///
/// Pure interval algebra:
/// - `merge(intervals)`: sorts `[start, end]` intervals and merges all overlapping or adjacent
///   intervals into minimal disjoint canonical form.
/// - `gaps(intervals)`: returns uncovered gaps between consecutive merged intervals.
/// - `contains_point(merged, x)`: O(log N) binary search over merged intervals.

fn sort_intervals(raw: list): list {
  out = []
  for item in raw {
    s = float(item[0])
    e = float(item[1])
    lo = s <= e ? s : e
    hi = s <= e ? e : s
    pair = [lo, hi]
    inserted = false
    next = []
    for cur in out {
      cs = float(cur[0])
      ce = float(cur[1])
      if !inserted && (lo < cs || (lo == cs && hi < ce)) {
        next = [...next, pair]
        inserted = true
      }
      next = [...next, cur]
    }
    if !inserted { next = [...next, pair] }
    out = next
  }
  return out
}

fn merge_intervals(raw: list): list {
  if raw.len == 0 { return [] }
  sorted = sort_intervals(raw)
  out = []
  cur_s = float(sorted[0][0])
  cur_e = float(sorted[0][1])
  for i in 1..sorted.len {
    ns = float(sorted[i][0])
    ne = float(sorted[i][1])
    if ns <= cur_e {
      if ne > cur_e { cur_e = ne }
    } else {
      out = [...out, [cur_s, cur_e]]
      cur_s = ns
      cur_e = ne
    }
  }
  out = [...out, [cur_s, cur_e]]
  return out
}

fn find_gaps(raw: list): list {
  m = merge_intervals(raw)
  if m.len < 2 { return [] }
  out = []
  for i in 1..m.len {
    out = [...out, [float(m[i - 1][1]), float(m[i][0])]]
  }
  return out
}

fn has_point(merged: list, x: float): bool {
  lo = 0
  hi = merged.len - 1
  for _k in 0..32 {
    if lo > hi { return false }
    mid = int(math.floor((lo + hi) / 2))
    iv = merged[mid]
    s = float(iv[0])
    e = float(iv[1])
    if x < s {
      hi = mid - 1
    } else if x > e {
      lo = mid + 1
    } else {
      return true
    }
  }
  return false
}

view merge(intervals: list): list = merge_intervals(intervals)
view gaps(intervals: list): list = find_gaps(intervals)
view contains_point(merged: list, x: float): bool = has_point(merged, x)

state ready {
  on coalesce(intervals: list) -> done(merge_intervals(intervals))
}

final state done(merged)
