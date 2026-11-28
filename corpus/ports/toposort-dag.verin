/// Port of marcelklehr/toposort (MIT License) — Kahn's Algorithm DAG Topological Sort & Cycle Detector.
/// Upstream: https://github.com/marcelklehr/toposort/blob/master/index.js
///
/// Deterministic O(V + E) topological ordering for dependency graphs:
/// - `sort(edges)`: accepts list of `[from, to]` directed edges
/// - Returns `{ ok: true, order: [...] }` on valid DAGs or `{ ok: false, order: [], error: "cyclic dependency" }` on cycles
/// - Prototype-safe node keys (`"n:"` prefix) prevent `__proto__`/`constructor` crashes.

fn toposort_edges(edges: list): record {
  nodes = []
  seen = {}
  indeg = {}
  adj = {}

  for e in edges {
    u = str(e[0])
    v = str(e[1])
    uk = "n:" + u
    vk = "n:" + v
    if !seen.has(uk) {
      seen = seen.set(uk, true)
      nodes = [...nodes, u]
      indeg = indeg.set(uk, 0)
      adj = adj.set(uk, [])
    }
    if !seen.has(vk) {
      seen = seen.set(vk, true)
      nodes = [...nodes, v]
      indeg = indeg.set(vk, 0)
      adj = adj.set(vk, [])
    }
    adj = adj.set(uk, [...adj[uk], v])
    indeg = indeg.set(vk, int(indeg[vk]) + 1)
  }

  queue = []
  for nd in nodes {
    if int(indeg["n:" + str(nd)]) == 0 {
      queue = [...queue, nd]
    }
  }

  order = []
  head = 0
  for _step in 0..(nodes.len + 1) {
    if head >= queue.len { break }
    cur = str(queue[head])
    head += 1
    order = [...order, cur]
    outs = adj["n:" + cur]
    for nxt in outs {
      nk = "n:" + str(nxt)
      d = int(indeg[nk]) - 1
      indeg = indeg.set(nk, d)
      if d == 0 {
        queue = [...queue, nxt]
      }
    }
  }

  if order.len != nodes.len {
    return { ok: false, order: [], error: "cyclic dependency detected" }
  }
  return { ok: true, order: order }
}

view sort(edges: list): record = toposort_edges(edges)

state ready {
  on resolve(edges: list) -> done(toposort_edges(edges))
}

final state done(result)
