/// Port of janogonzalez/ringbufferjs (MIT License) — Fixed-Capacity Circular Ring Buffer.
/// Upstream: https://github.com/janogonzalez/ringbufferjs/blob/master/index.js
///
/// Durable O(1) circular ring buffer statechart with:
/// - Formal safety invariants: `capacity >= 1`, `size >= 0`, `size <= capacity`, `head >= 0`, `head < capacity`
/// - Overwrites oldest element on full enqueue (emitting `evicted(old_val)`), zero array shifting
/// - Snapshot-persistent slots survive restarts cleanly.

input capacity: int = 16

var slots = {}
var head = 0
var size = 0
var evicted_count = 0

invariant capacity >= 1
invariant size >= 0
invariant size <= capacity
invariant head >= 0
invariant head < capacity

state ready {
  on enq(val) {
    tail = (head + size) % capacity
    tk = str(tail)
    if size == capacity {
      old = slots[tk]
      slots = slots.set(tk, val)
      head = (head + 1) % capacity
      evicted_count += 1
      emit evicted(old)
    } else {
      slots = slots.set(tk, val)
      size += 1
    }
  }

  on deq {
    if size == 0 {
      emit empty()
    } else {
      hk = str(head)
      val = slots[hk]
      head = (head + 1) % capacity
      size -= 1
      emit dequeued(val)
    }
  }

  on clear {
    slots = {}
    head = 0
    size = 0
  }
}

view peek = size > 0 ? slots[str(head)] : null
view len: int = size
view is_empty: bool = size == 0
view is_full: bool = size == capacity
view stats: record = { size: size, capacity: capacity, evicted: evicted_count }
