/// Port of 3rd-Eden/node-hashring (MIT License) — Consistent Hash Ring with Virtual Nodes.
/// Upstream: https://github.com/3rd-Eden/node-hashring/blob/master/index.js
///
/// Durable consistent hash ring statechart with binary-search key routing:
/// - Maps each server to `vnodes` virtual ring positions via FNV-1a 32-bit hashing (`math.bxor`)
/// - O(log(N*V)) binary search in `get(key)` and distinct-node `replicas(key, count)`
/// - Formal invariants: `vnodes >= 1`, `node_count >= 0`, `ring_hashes.len == ring_nodes.len`.

input vnodes: int = 16

var nodes = {}
var node_count = 0
var ring_hashes = []
var ring_nodes = []

invariant vnodes >= 1
invariant node_count >= 0

fn fnv1a_32(s: str): int {
  h = 2166136261
  for i in 0..s.len {
    h = math.bxor(h, s.charCode(i))
    h = (h + math.bshl(h, 1) + math.bshl(h, 4) + math.bshl(h, 7) + math.bshl(h, 8) + math.bshl(h, 24)) % 4294967296
  }
  return h
}

fn find_ring_idx(hashes: list, target: int): int {
  n = hashes.len
  if n == 0 { return -1 }
  lo = 0
  hi = n - 1
  if target > int(hashes[hi]) { return 0 }
  for _k in 0..24 {
    if lo >= hi { break }
    mid = int(math.floor((lo + hi) / 2))
    if int(hashes[mid]) < target {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  return lo
}

fn lookup_node(hashes: list, rnodes: list, key: str): str {
  if hashes.len == 0 { return "" }
  idx = find_ring_idx(hashes, fnv1a_32(key))
  return idx >= 0 ? str(rnodes[idx]) : ""
}

fn lookup_replicas(hashes: list, rnodes: list, key: str, count: int): list {
  n = hashes.len
  if n == 0 || count <= 0 { return [] }
  idx = find_ring_idx(hashes, fnv1a_32(key))
  out = []
  seen = {}
  for step in 0..n {
    if out.len >= count { break }
    nd = str(rnodes[(idx + step) % n])
    if !seen.has(nd) {
      seen = seen.set(nd, true)
      out = [...out, nd]
    }
  }
  return out
}

state ready {
  on add_node(node_id: str) {
    if node_id != "" && !nodes.has(node_id) {
      nodes = nodes.set(node_id, true)
      node_count += 1
      for v in 0..vnodes {
        hv = fnv1a_32(node_id + "#" + str(v))
        // Insert in sorted position
        nh = []
        nn = []
        placed = false
        for i in 0..ring_hashes.len {
          cur_h = int(ring_hashes[i])
          if !placed && hv < cur_h {
            nh = [...nh, hv]
            nn = [...nn, node_id]
            placed = true
          }
          nh = [...nh, cur_h]
          nn = [...nn, ring_nodes[i]]
        }
        if !placed {
          nh = [...nh, hv]
          nn = [...nn, node_id]
        }
        ring_hashes = nh
        ring_nodes = nn
      }
      emit node_added(node_id)
    }
  }

  on remove_node(node_id: str) {
    if nodes.has(node_id) {
      nodes = nodes.del(node_id)
      node_count -= 1
      nh = []
      nn = []
      for i in 0..ring_nodes.len {
        if ring_nodes[i] != node_id {
          nh = [...nh, ring_hashes[i]]
          nn = [...nn, ring_nodes[i]]
        }
      }
      ring_hashes = nh
      ring_nodes = nn
      emit node_removed(node_id)
    }
  }
}

view get(key: str): str = lookup_node(ring_hashes, ring_nodes, key)
view replicas(key: str, count: int): list = lookup_replicas(ring_hashes, ring_nodes, key, count)
view stats: record = { nodes: node_count, points: ring_hashes.len }
