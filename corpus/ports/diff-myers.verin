/// Port of kpdecker/jsdiff (BSD-3-Clause License) — Line-Level LCS Diff & Unified Patch Engine.
/// Upstream: https://github.com/kpdecker/jsdiff/blob/master/src/diff/line.js
///
/// Computes exact minimal line-level diffs via suffix-LCS DP:
/// - `diff_lines(old_txt, new_txt)`: returns list of `{ op: "eq" | "del" | "add", line }`
/// - `format_unified(old_txt, new_txt)`: renders `-`/`+`/` ` unified diff output
/// - Deterministic, zero-dependency, compiles cleanly to WASM and LLVM Native.

fn compute_line_diff(old_txt: str, new_txt: str): list {
  a = old_txt == "" ? [] : old_txt.split("\n")
  b = new_txt == "" ? [] : new_txt.split("\n")
  m = a.len
  n = b.len
  cols = n + 1

  // Build bottom-up LCS length table dp[(i * cols) + j] in a flat map (small files) or 2D list
  // Build rows from i = m down to 0
  rows = {}
  zero_row = []
  for _j in 0..=n { zero_row = [...zero_row, 0] }
  rows = rows.set(str(m), zero_row)

  ri = m - 1
  for _i in 0..m {
    below = rows[str(ri + 1)]
    // Build row ri from right to left using reversed list then reverse, or build via map
    rmap = {}
    rmap = rmap.set(str(n), 0)
    rj = n - 1
    for _j in 0..n {
      if a[ri] == b[rj] {
        rmap = rmap.set(str(rj), int(below[rj + 1]) + 1)
      } else {
        d1 = int(below[rj])
        d2 = int(rmap[str(rj + 1)])
        rmap = rmap.set(str(rj), d1 >= d2 ? d1 : d2)
      }
      rj -= 1
    }
    row_list = []
    for j in 0..=n { row_list = [...row_list, int(rmap[str(j)])] }
    rows = rows.set(str(ri), row_list)
    ri -= 1
  }

  // Trace optimal edit script forward
  out = []
  i = 0
  j = 0
  for _k in 0..(m + n + 4) {
    if i >= m && j >= n { break }
    if i < m && j < n && a[i] == b[j] {
      out = [...out, { op: "eq", line: a[i] }]
      i += 1
      j += 1
    } else if j < n && (i >= m || int(rows[str(i)][j + 1]) >= int(rows[str(i + 1)][j])) {
      out = [...out, { op: "add", line: b[j] }]
      j += 1
    } else {
      out = [...out, { op: "del", line: a[i] }]
      i += 1
    }
  }
  return out
}

fn format_diff(old_txt: str, new_txt: str): str {
  ops = compute_line_diff(old_txt, new_txt)
  lines = []
  for item in ops {
    p = item.op == "add" ? "+" : (item.op == "del" ? "-" : " ")
    lines = [...lines, p + str(item.line)]
  }
  return lines.join("\n")
}

view diff_lines(old_txt: str, new_txt: str): list = compute_line_diff(old_txt, new_txt)
view unified(old_txt: str, new_txt: str): str = format_diff(old_txt, new_txt)

state ready {
  on diff(old_txt: str, new_txt: str) -> done(compute_line_diff(old_txt, new_txt))
}

final state done(ops)
