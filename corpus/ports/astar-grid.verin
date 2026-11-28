/// Port of A* Heuristic Grid Shortest-Path Planner (MIT License).
/// Idiomatic StateScript v0.5: flat contiguous `i32[]`/`u8[]` gscore/closed/parent arrays,
/// O(log N) binary min-heap with `var` param mutation, and packed `struct PathResult`!
/// Eliminates ALL string-keyed hash maps and O(N^2) open-set array rebuilds!

struct PathResult {
  found: bool,
  steps: i32,
  path: list
}

fn iabs(x: i32): i32 {
  return x < 0 ? 0 - x : x
}

fn heap_push(var ids: i32[], var fs: i32[], id: i32, f: i32): i32 {
  ids.push(id)
  fs.push(f)
  i = ids.len - 1
  repeat until i <= 0 limit 64 {
    p = int((i - 1) / 2)
    if fs[i] < fs[p] {
      ids.swap(i, p)
      fs.swap(i, p)
      i = p
    } else {
      break
    }
  }
  return ids.len
}

fn heap_pop(var ids: i32[], var fs: i32[]): i32 {
  top = ids[0]
  last_id = ids.pop()
  last_f = fs.pop()
  n = ids.len
  if n > 0 {
    ids[0] = last_id
    fs[0] = last_f
    i = 0
    repeat until false limit 64 {
      l = i * 2 + 1
      if l >= n { break }
      r = l + 1
      best = (r < n && fs[r] < fs[l]) ? r : l
      if fs[best] < fs[i] {
        ids.swap(i, best)
        fs.swap(i, best)
        i = best
      } else {
        break
      }
    }
  }
  return top
}

fn astar_solve(grid: list, sx: i32, sy: i32, gx: i32, gy: i32): PathResult {
  h = grid.len
  if h == 0 { return PathResult { found: false, steps: -1, path: [] } }
  w = grid[0].len
  if sx < 0 || sx >= w || sy < 0 || sy >= h || gx < 0 || gx >= w || gy < 0 || gy >= h {
    return PathResult { found: false, steps: -1, path: [] }
  }
  if int(grid[sy][sx]) != 0 || int(grid[gy][gx]) != 0 {
    return PathResult { found: false, steps: -1, path: [] }
  }
  if sx == gx && sy == gy { return PathResult { found: true, steps: 0, path: [[sx, sy]] } }

  size = w * h
  inf = 1_000_000_000
  walls = u8[size]
  for ry in 0..h {
    row = grid[ry]
    base = ry * w
    for rx in 0..w {
      if int(row[rx]) != 0 { walls[base + rx] = 1 }
    }
  }
  gscore = i32[size; inf]
  closed = u8[size]
  parent = i32[size; -1]
  open_id = i32[](cap: size)
  open_f = i32[](cap: size)

  start_id = sy * w + sx
  goal_id = gy * w + gx
  gscore[start_id] = 0
  heap_push(open_id, open_f, start_id, iabs(gx - sx) + iabs(gy - sy))

  dx = i32[4]
  dy = i32[4]
  dx[0] = 1; dx[1] = -1; dx[2] = 0; dx[3] = 0
  dy[0] = 0; dy[1] = 0; dy[2] = 1; dy[3] = -1

  repeat until open_id.len == 0 limit 1_000_000 {
    cid = heap_pop(open_id, open_f)
    if closed[cid] != 0 { continue }
    if cid == goal_id { break }
    closed[cid] = 1
    cg = gscore[cid]
    cy = int(cid / w)
    cx = cid - cy * w
    for d in 0..4 {
      nx = cx + dx[d]
      ny = cy + dy[d]
      if nx < 0 || nx >= w || ny < 0 || ny >= h { continue }
      nid = ny * w + nx
      if walls[nid] != 0 || closed[nid] != 0 { continue }
      tg = cg + 1
      if tg < gscore[nid] {
        gscore[nid] = tg
        parent[nid] = cid
        heap_push(open_id, open_f, nid, tg + iabs(gx - nx) + iabs(gy - ny))
      }
    }
  }

  if gscore[goal_id] >= inf { return PathResult { found: false, steps: -1, path: [] } }
  rev = i32[](cap: gscore[goal_id] + 1)
  cur = goal_id
  repeat until cur < 0 limit 1_000_000 {
    rev.push(cur)
    if cur == start_id { break }
    cur = parent[cur]
  }
  path = []
  rn = rev.len
  for i in 0..rn {
    cell = rev[rn - 1 - i]
    cy = int(cell / w)
    cx = cell - cy * w
    path = [...path, [cx, cy]]
  }
  return PathResult { found: true, steps: gscore[goal_id], path }
}

view find_path(grid: list, sx: i32, sy: i32, gx: i32, gy: i32): PathResult = astar_solve(grid, sx, sy, gx, gy)

state ready {
  on plan(grid: list, sx: i32, sy: i32, gx: i32, gy: i32) -> done(astar_solve(grid, sx, sy, gx, gy))
}

final state done(result)
