/// Port of jshttp/range-parser (MIT License) — RFC 7233 HTTP Range Header Parser & Combiner.
/// Upstream: https://github.com/jshttp/range-parser/blob/master/index.js
///
/// Parses `Range: bytes=0-499, 500-999, -200` headers relative to total `size`:
/// - Returns `{ code: 0, type: "bytes", ranges: [{ start, end }, ...] }` on success
/// - Returns `{ code: -2 }` for malformed header, `{ code: -1 }` for unsatisfiable ranges
/// - Optional `combine: bool` sorts and merges overlapping/adjacent byte ranges
/// - Bug fix vs OG: rejects non-digit trailing garbage (OG `parseInt("10xyz", 10)` accepted 10).

fn parse_nonneg_int(s: str): int {
  t = s.trim()
  if t == "" || !t.matches("^[0-9]+$") { return -1 }
  return int(t)
}

fn combine_ranges(ranges: list): list {
  n = ranges.len
  if n <= 1 { return ranges }
  // Insertion sort by start ascending (typical HTTP Range has 1..16 spans)
  sorted = []
  for r in ranges {
    inserted = false
    next_s = []
    for cur in sorted {
      if !inserted && r.start < cur.start {
        next_s = [...next_s, r]
        inserted = true
      }
      next_s = [...next_s, cur]
    }
    if !inserted { next_s = [...next_s, r] }
    sorted = next_s
  }
  merged = []
  cur_s = int(sorted[0].start)
  cur_e = int(sorted[0].end)
  for i in 1..sorted.len {
    r = sorted[i]
    rs = int(r.start)
    re = int(r.end)
    if rs > cur_e + 1 {
      merged = [...merged, { start: cur_s, end: cur_e }]
      cur_s = rs
      cur_e = re
    } else if re > cur_e {
      cur_e = re
    }
  }
  merged = [...merged, { start: cur_s, end: cur_e }]
  return merged
}

fn parse_range(size: int, header: str, combine: bool): record {
  eq = header.indexOf("=")
  if eq <= 0 { return { code: -2, type: "", ranges: [] } }
  unit = header.slice(0, eq).trim()
  specs = header.slice(eq + 1).split(",")
  ranges = []
  for sp in specs {
    dash = sp.indexOf("-")
    if dash >= 0 {
      left = sp.slice(0, dash).trim()
      right = sp.slice(dash + 1).trim()
      s = -1
      e = -1
      if left == "" && right != "" {
        suffix = parse_nonneg_int(right)
        if suffix > 0 {
          s = size - suffix
          if s < 0 { s = 0 }
          e = size - 1
        }
      } else if left != "" && right == "" {
        s = parse_nonneg_int(left)
        e = size - 1
      } else if left != "" && right != "" {
        s = parse_nonneg_int(left)
        e = parse_nonneg_int(right)
      }
      if e > size - 1 { e = size - 1 }
      if s >= 0 && e >= 0 && s <= e {
        ranges = [...ranges, { start: s, end: e }]
      }
    }
  }
  if ranges.len == 0 { return { code: -1, type: unit, ranges: [] } }
  final_r = combine ? combine_ranges(ranges) : ranges
  return { code: 0, type: unit, ranges: final_r }
}

view parse(size: int, header: str, combine: bool = false): record = parse_range(size, header, combine)

state ready {
  on eval(size: int, header: str, combine: bool) -> done(parse_range(size, header, combine))
}

final state done(result)
