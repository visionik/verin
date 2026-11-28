/// Port of mourner/tinyqueue (ISC License) — Binary Min-Heap Priority Queue Statechart (v0.6 S2).
/// Upstream: https://github.com/mourner/tinyqueue/blob/main/index.js
///
/// Durable O(log N) binary min-heap backed by flat unboxed `f64[]` priorities + `i32[]` handle IDs
/// and O(1) `map.new()` payload storage (zero string formatting or allocations during sift-up/sift-down!).

var prios: f64[] = f64[1024]
var ids: i32[] = i32[1024]
var vals = map.new(cap: 64)
var size: i32 = 0
var next_id: i32 = 1
var pushed_total: i32 = 0
var popped_total: i32 = 0

invariant size >= 0
invariant pushed_total >= popped_total

state ready {
  on push(prio: f64, val) {
    pos = size
    id = next_id
    next_id += 1
    size += 1
    pushed_total += 1
    vals.set(str(id), val)
    for _k in 0..20 {
      if pos <= 0 { break }
      parent = (pos - 1) / 2
      parent = i32(math.floor(parent))
      pp = prios[parent]
      if prio >= pp { break }
      prios[pos] = pp
      ids[pos] = ids[parent]
      pos = parent
    }
    prios[pos] = prio
    ids[pos] = id
  }

  on pop {
    if size == 0 {
      emit empty()
    } else {
      top_p = prios[0]
      top_id = ids[0]
      top_k = str(top_id)
      top_v = vals.get(top_k)
      vals.del(top_k)
      size -= 1
      popped_total += 1
      if size > 0 {
        lp = prios[size]
        lid = ids[size]
        pos = 0
        half = i32(math.floor(size / 2))
        for _k in 0..20 {
          if pos >= half { break }
          left = pos * 2 + 1
          best_idx = left
          best_p = prios[left]
          right = left + 1
          if right < size {
            rp = prios[right]
            if rp < best_p {
              best_idx = right
              best_p = rp
            }
          }
          if best_p >= lp { break }
          prios[pos] = best_p
          ids[pos] = ids[best_idx]
          pos = best_idx
        }
        prios[pos] = lp
        ids[pos] = lid
      }
      emit popped(top_p, top_v)
    }
  }

  on clear {
    vals = map.new(cap: 64)
    size = 0
  }
}

view peek = size > 0 ? { p: prios[0], v: vals.peek(str(ids[0])) } : null
view len: i32 = size
view stats: record = { size: size, pushed: pushed_total, popped: popped_total }
