/// Port of 3rd-Eden/node-hashring (MIT License) — Consistent Hash Ring with Virtual Nodes (v0.6 S2).
/// Upstream: https://github.com/3rd-Eden/node-hashring/blob/master/index.js
///
/// Durable consistent hash ring statechart using native `u32` FNV-1a (`s.byte(i)` + `wrap.mul`),
/// native O(log N) `ring_hashes.bsearch(h)`, and O(1) `map.new()` node tracking.

input vnodes: i32 = 16

var nodes = map.new(cap: 32)
var node_count: i32 = 0
var ring_hashes = []
var ring_nodes = []

invariant vnodes >= 1
invariant node_count >= 0

fn fnv1a_32(s: str): u32 {
  h: u32 = 0x811C_9DC5
  for i in 0..s.len {
    h = h.bxor(s.byte(i)) | wrap.mul(0x0100_0193)
  }
  return h
}

fn find_ring_idx(hashes: list, target: u32): i32 {
  n = hashes.len
  if n == 0 { return -1 }
  idx = hashes.bsearch(target)
  if idx >= 0 { return idx }
  ins = -idx - 1
  return ins >= n ? 0 : ins
}

fn lookup_node(hashes: list, rnodes: list, key: str): str {
  if hashes.len == 0 { return "" }
  idx = find_ring_idx(hashes, fnv1a_32(key))
  return idx >= 0 ? str(rnodes[idx]) : ""
}

fn lookup_replicas(hashes: list, rnodes: list, key: str, count: i32): list {
  n = hashes.len
  if n == 0 || count <= 0 { return [] }
  idx = find_ring_idx(hashes, fnv1a_32(key))
  out = []
  seen = map.new(cap: 8)
  for step in 0..n {
    if out.len >= count { break }
    nd = str(rnodes[(idx + step) % n])
    if !seen.has(nd) {
      seen.set(nd, true)
      out.push(nd)
    }
  }
  return out
}

state ready {
  on add_node(node_id: str) {
    if node_id != "" && !nodes.has(node_id) {
      nodes.set(node_id, true)
      node_count += 1
      for v in 0..vnodes {
        hv = fnv1a_32(node_id + "#" + str(v))
        nh = []
        nn = []
        placed = false
        for i in 0..ring_hashes.len {
          cur_h = u32(int(ring_hashes[i]))
          if !placed && hv < cur_h {
            nh.push(hv)
            nn.push(node_id)
            placed = true
          }
          nh.push(cur_h)
          nn.push(ring_nodes[i])
        }
        if !placed {
          nh.push(hv)
          nn.push(node_id)
        }
        ring_hashes = nh
        ring_nodes = nn
      }
      emit node_added(node_id)
    }
  }

  on remove_node(node_id: str) {
    if nodes.has(node_id) {
      nodes.del(node_id)
      node_count -= 1
      nh = []
      nn = []
      for i in 0..ring_nodes.len {
        if ring_nodes[i] != node_id {
          nh.push(ring_hashes[i])
          nn.push(ring_nodes[i])
        }
      }
      ring_hashes = nh
      ring_nodes = nn
      emit node_removed(node_id)
    }
  }
}

view get(key: str): str = lookup_node(ring_hashes, ring_nodes, key)
view replicas(key: str, count: i32): list = lookup_replicas(ring_hashes, ring_nodes, key, count)
view stats: record = { nodes: node_count, points: ring_hashes.len }
