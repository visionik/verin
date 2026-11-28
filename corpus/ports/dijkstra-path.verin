/// Port of tcort/dijkstrajs (MIT License) — Weighted Directed Graph Shortest-Path Solver.
/// Idiomatic StateScript v0.5: packed `struct ShortestPath`, `f64` casts, underscore literals,
/// and `repeat until limit` without dummy counter variables!

struct ShortestPath {
  found: bool,
  cost: f64,
  path: list
}

fn find_shortest(graph: record, start: str, goal: str): ShortestPath {
  if start == goal { return ShortestPath { found: true, cost: 0.0, path: [start] } }
  if !graph.has(start) { return ShortestPath { found: false, cost: -1.0, path: [] } }

  dist = {}.set(start, 0.0)
  prev = {}
  visited = {}
  nodes = [start]

  max_steps = graph.keys().len + 4
  for _iter in 0..max_steps {
    best_u = ""
    best_d = 999_999_999_999.0
    for u in nodes {
      us = str(u)
      if visited.has(us) { continue }
      d = f64(dist[us])
      if d < best_d {
        best_d = d
        best_u = us
      }
    }
    if best_u == "" || best_u == goal { break }
    visited = visited.set(best_u, true)

    if !graph.has(best_u) { continue }
    nbrs = graph[best_u]
    for nb in nbrs.keys() {
      ns = str(nb)
      if visited.has(ns) { continue }
      w = f64(nbrs[ns])
      if w < 0.0 { return ShortestPath { found: false, cost: -1.0, path: [] } }
      nd = best_d + w
      if !dist.has(ns) || nd < f64(dist[ns]) {
        if !dist.has(ns) { nodes = [...nodes, ns] }
        dist = dist.set(ns, nd)
        prev = prev.set(ns, best_u)
      }
    }
  }

  if !dist.has(goal) { return ShortestPath { found: false, cost: -1.0, path: [] } }
  rev = [goal]
  cur = goal
  repeat until cur == start limit 100_000 {
    if !prev.has(cur) { return ShortestPath { found: false, cost: -1.0, path: [] } }
    cur = str(prev[cur])
    rev = [...rev, cur]
  }
  path = []
  rn = rev.len
  for i in 0..rn {
    path = [...path, rev[rn - 1 - i]]
  }
  return ShortestPath { found: true, cost: f64(dist[goal]), path }
}

view shortest_path(graph: record, start: str, goal: str): ShortestPath = find_shortest(graph, start, goal)

state ready {
  on solve(graph: record, start: str, goal: str) -> done(find_shortest(graph, start, goal))
}

final state done(result)
