/// Port of mourner/tinyqueue (ISC License) — Binary Min-Heap Priority Queue Statechart.
/// Upstream: https://github.com/mourner/tinyqueue/blob/main/index.js
///
/// Durable O(log N) binary min-heap priority queue:
/// - Stores `(prio, val)` nodes in a flat indexed map with O(1) CoW durable updates
/// - Supports `push(prio, val)`, `pop`, `clear`, `peek`, `len`
/// - Formal safety invariants: `size >= 0`, `pushed_total >= popped_total`.

var heap = {}
var size = 0
var pushed_total = 0
var popped_total = 0

invariant size >= 0
invariant pushed_total >= popped_total

state ready {
  on push(prio: float, val) {
    pos = size
    size += 1
    pushed_total += 1
    item = { p: prio, v: val }
    for _k in 0..32 {
      if pos <= 0 { break }
      parent = int(math.floor((pos - 1) / 2))
      pnode = heap[str(parent)]
      if prio >= float(pnode.p) { break }
      heap = heap.set(str(pos), pnode)
      pos = parent
    }
    heap = heap.set(str(pos), item)
  }

  on pop {
    if size == 0 {
      emit empty()
    } else {
      top = heap["0"]
      size -= 1
      popped_total += 1
      if size > 0 {
        last = heap[str(size)]
        heap = heap.del(str(size))
        lp = float(last.p)
        pos = 0
        half = int(math.floor(size / 2))
        for _k in 0..32 {
          if pos >= half { break }
          left = pos * 2 + 1
          best_idx = left
          best = heap[str(left)]
          right = left + 1
          if right < size {
            rn = heap[str(right)]
            if float(rn.p) < float(best.p) {
              best_idx = right
              best = rn
            }
          }
          if float(best.p) >= lp { break }
          heap = heap.set(str(pos), best)
          pos = best_idx
        }
        heap = heap.set(str(pos), last)
      } else {
        heap = heap.del("0")
      }
      emit popped(top.p, top.v)
    }
  }

  on clear {
    heap = {}
    size = 0
  }
}

view peek = size > 0 ? heap["0"] : null
view len: int = size
view stats: record = { size: size, pushed: pushed_total, popped: popped_total }
