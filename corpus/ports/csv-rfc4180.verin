/// Port of vanillaes/csv (MIT License) — RFC 4180 CSV Parser & Stringifier.
/// Upstream: https://github.com/vanillaes/csv/blob/main/src/parse.js
///
/// OG Bugs/Issues Fixed in StateScript:
/// 1. OG `inferType()` used unanchored `/[+-]?(\d*[.])?\d+/` — matching `"user42"` as a float
///    and silently corrupting it to `NaN`! Fixed with anchored `^-?(0|[1-9][0-9]*)(\.[0-9]+)?$`.
/// 2. Zero-regex single-pass finite-state character scanner avoids JS sticky RegExp overhead.

fn infer_cell(raw: str, typed: bool) {
  if !typed { return raw }
  if raw == "true" { return true }
  if raw == "false" { return false }
  if raw.matches("^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$") {
    if raw.has(".") { return float(raw) }
    return int(raw)
  }
  return raw
}

fn parse_csv(src: str, typed: bool): list {
  n = src.len
  if n == 0 { return [] }
  rows = []
  row = []
  cell = ""
  // states: 0 = field start, 1 = unquoted, 2 = quoted, 3 = quote-seen-in-quoted
  st = 0
  i = 0

  for _step in 0..n {
    if i < n {
      ch = src.slice(i, i + 1)
      i += 1
      if st == 0 {
        if ch == "\"" {
          st = 2
        } else if ch == "," {
          row = [...row, infer_cell(cell, typed)]
          cell = ""
        } else if ch == "\r" {
          if i < n && src.slice(i, i + 1) == "\n" { i += 1 }
          row = [...row, infer_cell(cell, typed)]
          rows = [...rows, row]
          row = []
          cell = ""
        } else if ch == "\n" {
          row = [...row, infer_cell(cell, typed)]
          rows = [...rows, row]
          row = []
          cell = ""
        } else {
          cell = cell + ch
          st = 1
        }
      } else if st == 1 {
        if ch == "," {
          row = [...row, infer_cell(cell, typed)]
          cell = ""
          st = 0
        } else if ch == "\r" {
          if i < n && src.slice(i, i + 1) == "\n" { i += 1 }
          row = [...row, infer_cell(cell, typed)]
          rows = [...rows, row]
          row = []
          cell = ""
          st = 0
        } else if ch == "\n" {
          row = [...row, infer_cell(cell, typed)]
          rows = [...rows, row]
          row = []
          cell = ""
          st = 0
        } else {
          cell = cell + ch
        }
      } else if st == 2 {
        if ch == "\"" {
          st = 3
        } else {
          cell = cell + ch
        }
      } else {
        // st == 3: saw closing/escaped quote
        if ch == "\"" {
          cell = cell + "\""
          st = 2
        } else if ch == "," {
          row = [...row, infer_cell(cell, typed)]
          cell = ""
          st = 0
        } else if ch == "\r" {
          if i < n && src.slice(i, i + 1) == "\n" { i += 1 }
          row = [...row, infer_cell(cell, typed)]
          rows = [...rows, row]
          row = []
          cell = ""
          st = 0
        } else if ch == "\n" {
          row = [...row, infer_cell(cell, typed)]
          rows = [...rows, row]
          row = []
          cell = ""
          st = 0
        } else {
          cell = cell + ch
          st = 1
        }
      }
    }
  }

  if row.len > 0 || cell != "" || st == 3 {
    row = [...row, infer_cell(cell, typed)]
    rows = [...rows, row]
  }
  return rows
}

fn stringify_csv(rows: list, eof: bool): str {
  lines = []
  for row in rows {
    cells = []
    for col in row {
      s = str(col)
      if s.has("\"") || s.has(",") || s.has("\n") || s.has("\r") {
        cells = [...cells, "\"" + s.replace("\"", "\"\"") + "\""]
      } else {
        cells = [...cells, s]
      }
    }
    lines = [...lines, cells.join(",")]
  }
  out = lines.join("\n")
  if eof && out != "" { return out + "\n" }
  return out
}

view parse(src: str, typed: bool): list = parse_csv(src, typed)
view stringify(rows: list, eof: bool): str = stringify_csv(rows, eof)

state ready {
  on decode_csv(src: str, typed: bool) -> done(parse_csv(src, typed))
}

final state done(table)
