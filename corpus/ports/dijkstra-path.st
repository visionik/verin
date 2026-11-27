/// Port of tcort/dijkstrajs (MIT License) — Weighted Directed Graph Shortest-Path Solver.
/// Upstream: https://github.com/tcort/dijkstrajs/blob/master/dijkstra.js
///
/// Pure Dijkstra shortest-path solver over adjacency records (`{ a: { b: 7, c: 9 }, ... }`):
/// - Explicitly validates non-negative edge weights (eliminates infinite-loop vulnerability
///   on malformed negative weights).
/// - Returns deterministic `{ found, cost, path }` with zero external heap dependencies.

fn find_shortest(graph: record, start: str, goal: str): record {
  if start == goal { return { found: true, cost: 0.0, path: [start] } }
  if !graph.has(start) { return { found: false, cost: -1.0, path: [] } }

  dist = {}.set(start, 0.0)
  prev = {}
  visited = {}
  nodes = [start]

  max_steps = graph.keys().len + 4
  for _iter in 0..max_steps {
    // Pick unvisited node with smallest tentative distance
    best_u = ""
    best_d = 999999999999.0
    for u in nodes {
      us = str(u)
      if visited.has(us) { continue }
      d = float(dist[us])
      if d < best_d {
        best_d = d
        best_u = us
      }
    }
    if best_u == "" { break }
    if best_u == goal { break }
    visited = visited.set(best_u, true)

    if !graph.has(best_u) { continue }
    nbrs = graph[best_u]
    for nb in nbrs.keys() {
      ns = str(nb)
      if visited.has(ns) { continue }
      w = float(nbrs[ns])
      if w < 0.0 { return { found: false, cost: -1.0, path: [] } }
      nd = best_d + w
      if !dist.has(ns) || nd < float(dist[ns]) {
        if !dist.has(ns) { nodes = [...nodes, ns] }
        dist = dist.set(ns, nd)
        prev = prev.set(ns, best_u)
      }
    }
  }

  if !dist.has(goal) { return { found: false, cost: -1.0, path: [] } }
  // Reconstruct path goal -> start then reverse
  rev = [goal]
  cur = goal
  for _k in 0..max_steps {
    if cur == start { break }
    if !prev.has(cur) { return { found: false, cost: -1.0, path: [] } }
    cur = str(prev[cur])
    rev = [...rev, cur]
  }
  path = []
  rn = rev.len
  for i in 0..rn {
    path = [...path, rev[rn - 1 - i]]
  }
  return { found: true, cost: float(dist[goal]), path: path }
}

view shortest_path(graph: record, start: str, goal: str): record = find_shortest(graph, start, goal)

state ready {
  on solve(graph: record, start: str, goal: str) -> done(find_shortest(graph, start, goal))
}

final state done(result)
