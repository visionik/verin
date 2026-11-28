/// Port of Lamport / Fidge-Mattern Vector Clock Causality Tracker Statechart (MIT License).
/// Spec: Mattern (1988) & Fidge (1988) — Partial Order Causality for Distributed Systems.
///
/// Durable replica Vector Clock statechart + pure lattice comparison & merge views:
/// - `tick()`: increments local replica logical clock monotonically.
/// - `merge(remote)`: point-wise maximum join + local tick (guarantees happens-before).
/// - `compare(a, b)`: classifies causality into `"equal"`, `"before"` (a -> b),
///   `"after"` (b -> a), or `"concurrent"` (a || b)!
/// - Formal `invariant`s prove monotonic `local_ticks >= 0` and `merges >= 0`.

input node_id: str = "n1"

var clock: record = {}
var local_ticks: int = 0
var merges: int = 0

invariant local_ticks >= 0
invariant merges >= 0

fn vc_get(vc: record, k: str): int {
  return vc.has(k) ? int(vc[k]) : 0
}

fn vc_merge(a: record, b: record): record {
  out = a
  for k in b.keys() {
    ks = str(k)
    va = vc_get(out, ks)
    vb = int(b[ks])
    if vb > va { out = out.set(ks, vb) }
  }
  return out
}

fn vc_compare(a: record, b: record): str {
  a_less = false
  b_less = false
  for k in a.keys() {
    ks = str(k)
    va = int(a[ks])
    vb = vc_get(b, ks)
    if va < vb { a_less = true }
    if va > vb { b_less = true }
  }
  for k in b.keys() {
    ks = str(k)
    if a.has(ks) { continue }
    vb = int(b[ks])
    if vb > 0 { a_less = true }
  }
  if !a_less && !b_less { return "equal" }
  if a_less && !b_less { return "before" }
  if b_less && !a_less { return "after" }
  return "concurrent"
}

view current(): record = clock
view merge_clocks(a: record, b: record): record = vc_merge(a, b)
view compare(a: record, b: record): str = vc_compare(a, b)

state active {
  on tick() {
    cur = vc_get(clock, node_id)
    clock = clock.set(node_id, cur + 1)
    local_ticks += 1
  }
  on receive(remote: record) {
    merged = vc_merge(clock, remote)
    cur = vc_get(merged, node_id)
    clock = merged.set(node_id, cur + 1)
    merges += 1
  }
}
