/// Port of A* Heuristic Grid Shortest-Path Planner (MIT License).
/// Spec: Hart, Nilsson & Raphael (1968) — A* Search with Admissible Manhattan Heuristic.
///
/// Pure 4-directional grid pathfinder (`0` = open, `1` = wall):
/// - Uses admissible Manhattan distance `|x1 - x2| + |y1 - y2|` guaranteeing optimal shortest paths.
/// - Returns `{ found, steps, path }` with coordinate pairs `[[x, y], ...]` and rejects
///   out-of-bounds or blocked start/goal cells cleanly.

fn iabs(x: int): int {
  return x < 0 ? 0 - x : x
}

fn cell_key(x: int, y: int): str {
  return str(x) + "," + str(y)
}

fn astar_solve(grid: list, sx: int, sy: int, gx: int, gy: int): record {
  h = grid.len
  if h == 0 { return { found: false, steps: -1, path: [] } }
  w = grid[0].len
  if sx < 0 || sx >= w || sy < 0 || sy >= h || gx < 0 || gx >= w || gy < 0 || gy >= h {
    return { found: false, steps: -1, path: [] }
  }
  if int(grid[sy][sx]) != 0 || int(grid[gy][gx]) != 0 {
    return { found: false, steps: -1, path: [] }
  }
  if sx == gx && sy == gy { return { found: true, steps: 0, path: [[sx, sy]] } }

  sk = cell_key(sx, sy)
  gk = cell_key(gx, gy)
  open = [{ x: sx, y: sy, k: sk, f: iabs(gx - sx) + iabs(gy - sy) }]
  gscore = {}.set(sk, 0)
  closed = {}
  parent = {}

  dx = [1, -1, 0, 0]
  dy = [0, 0, 1, -1]
  max_iter = w * h + 4
  for _step in 0..max_iter {
    if open.len == 0 { break }
    // Pick node in open with lowest f-score
    best_i = 0
    best_f = int(open[0].f)
    for i in 1..open.len {
      fi = int(open[i].f)
      if fi < best_f {
        best_f = fi
        best_i = i
      }
    }
    cur = open[best_i]
    // Remove best_i from open
    next_open = []
    for i in 0..open.len {
      if i != best_i { next_open = [...next_open, open[i]] }
    }
    open = next_open

    ck = str(cur.k)
    if closed.has(ck) { continue }
    if ck == gk { break }
    closed = closed.set(ck, true)
    cg = int(gscore[ck])
    cx = int(cur.x)
    cy = int(cur.y)

    for d in 0..4 {
      nx = cx + int(dx[d])
      ny = cy + int(dy[d])
      if nx < 0 || nx >= w || ny < 0 || ny >= h { continue }
      if int(grid[ny][nx]) != 0 { continue }
      nk = cell_key(nx, ny)
      if closed.has(nk) { continue }
      tg = cg + 1
      if !gscore.has(nk) || tg < int(gscore[nk]) {
        gscore = gscore.set(nk, tg)
        parent = parent.set(nk, [cx, cy])
        nf = tg + iabs(gx - nx) + iabs(gy - ny)
        open = [...open, { x: nx, y: ny, k: nk, f: nf }]
      }
    }
  }

  if !gscore.has(gk) { return { found: false, steps: -1, path: [] } }
  rev = [[gx, gy]]
  px = gx
  py = gy
  for _k in 0..max_iter {
    if px == sx && py == sy { break }
    pk = cell_key(px, py)
    if !parent.has(pk) { break }
    pr = parent[pk]
    px = int(pr[0])
    py = int(pr[1])
    rev = [...rev, [px, py]]
  }
  path = []
  rn = rev.len
  for i in 0..rn { path = [...path, rev[rn - 1 - i]] }
  return { found: true, steps: int(gscore[gk]), path: path }
}

view find_path(grid: list, sx: int, sy: int, gx: int, gy: int): record = astar_solve(grid, sx, sy, gx, gy)

state ready {
  on plan(grid: list, sx: int, sy: int, gx: int, gy: int) -> done(astar_solve(grid, sx, sy, gx, gy))
}

final state done(result)
