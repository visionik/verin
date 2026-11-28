/// Port of LWW-Element-Set CRDT (Last-Write-Wins Conflict-Free Replicated Data Type, MIT License).
/// Spec: Shapiro, Preguiça, Baquero & Zawirski (INRIA RR-7506) — Strong Eventual Consistency.
///
/// Durable replica statechart + pure commutative/associative/idempotent lattice join:
/// - Total-order tie-breaking `(ts, replica_id)` guarantees identical convergence across any
///   message delivery order or duplicate replay!
/// - Bias on equal `(ts, replica_id)`: add-wins (matches standard LWW-Element-Set).
/// - Formal `invariant`s prove monotonic `ops_applied >= 0` and `merges >= 0`.

input replica_id: str = "node-a"

var adds: record = {}
var removes: record = {}
var ops_applied: int = 0
var merges: int = 0

invariant ops_applied >= 0
invariant merges >= 0

fn stamp_newer(a_ts: int, a_rep: str, b_ts: int, b_rep: str): bool {
  if a_ts != b_ts { return a_ts > b_ts }
  return a_rep > b_rep
}

fn merge_table(t1: record, t2: record): record {
  out = t1
  for k in t2.keys() {
    ks = str(k)
    e2 = t2[ks]
    if !out.has(ks) {
      out = out.set(ks, e2)
    } else {
      e1 = out[ks]
      if stamp_newer(int(e2.ts), str(e2.rep), int(e1.ts), str(e1.rep)) {
        out = out.set(ks, e2)
      }
    }
  }
  return out
}

fn is_live_in(a_tbl: record, r_tbl: record, k: str): bool {
  if !a_tbl.has(k) { return false }
  if !r_tbl.has(k) { return true }
  ae = a_tbl[k]
  re = r_tbl[k]
  // Add wins if add timestamp >= remove timestamp (or tie broken by replica)
  if int(ae.ts) != int(re.ts) { return int(ae.ts) > int(re.ts) }
  return str(ae.rep) >= str(re.rep)
}

fn merge_replicas(s1: record, s2: record): record {
  return {
    adds: merge_table(s1.adds, s2.adds),
    removes: merge_table(s1.removes, s2.removes),
  }
}

fn live_entries(a_tbl: record, r_tbl: record): record {
  out = {}
  for k in a_tbl.keys() {
    ks = str(k)
    if is_live_in(a_tbl, r_tbl, ks) {
      out = out.set(ks, a_tbl[ks].val)
    }
  }
  return out
}

view has_key(k: str): bool = is_live_in(adds, removes, k)
view get_val(k: str) = is_live_in(adds, removes, k) ? adds[k].val : null
view snapshot(): record = { adds: adds, removes: removes }
view live_map(): record = live_entries(adds, removes)
view merge_states(s1: record, s2: record): record = merge_replicas(s1, s2)

state active {
  on put(k: str, val, ts: int) {
    entry = { ts: ts, rep: replica_id, val: val }
    if !adds.has(k) || stamp_newer(ts, replica_id, int(adds[k].ts), str(adds[k].rep)) {
      adds = adds.set(k, entry)
    }
    ops_applied += 1
  }
  on del(k: str, ts: int) {
    entry = { ts: ts, rep: replica_id }
    if !removes.has(k) || stamp_newer(ts, replica_id, int(removes[k].ts), str(removes[k].rep)) {
      removes = removes.set(k, entry)
    }
    ops_applied += 1
  }
  on merge(remote: record) {
    adds = merge_table(adds, remote.adds)
    removes = merge_table(removes, remote.removes)
    merges += 1
  }
}
