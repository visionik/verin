/// Port of segmentio/pg-escape (MIT License) — PostgreSQL SQL Format, Identifier & Literal Escaper.
/// Upstream: https://github.com/segmentio/pg-escape/blob/master/index.js
///
/// Zero-dependency, zero-RegExp PostgreSQL query formatter & injection-safe escaper:
/// - Eliminates OG's `fs.readFileSync('reserved.txt')` startup I/O by embedding core SQL
///   reserved words directly in compiled O(1) match dispatch!
/// - `ident(s)`: leaves valid unquoted identifiers bare and double-quotes (`""`-escaped)
///   reserved words or identifiers with special chars.
/// - `literal(s)`: escapes `'` -> `''`, `\` -> `\\` (with PostgreSQL `E'...'` prefix), and `null` -> `NULL`.
/// - `format(fmt, args)`: single-pass `%s` (string), `%I` (identifier), `%L` (literal), `%%` formatter.

fn is_reserved_sql(w: str): bool {
  return match w.lower() {
    "select" | "from" | "where" | "table" | "user" | "order" | "group" | "limit" => true,
    "insert" | "update" | "delete" | "drop" | "create" | "alter" | "index" | "join" => true,
    "and" | "or" | "not" | "null" | "true" | "false" | "in" | "as" | "by" | "on" => true,
    "into" | "values" | "set" | "having" | "distinct" | "union" | "case" | "when" => true,
    "then" | "else" | "end" | "all" | "any" | "primary" | "key" | "foreign" | "check" => true,
    "default" | "grant" | "column" | "constraint" | "window" | "returning" => true,
    _ => false,
  }
}

fn is_valid_ident(s: str): bool {
  n = s.len
  if n == 0 || is_reserved_sql(s) { return false }
  c0 = s.slice(0, 1)
  if !((c0 >= "a" && c0 <= "z") || (c0 >= "A" && c0 <= "Z") || c0 == "_") { return false }
  for i in 1..n {
    c = s.slice(i, i + 1)
    if !((c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || (c >= "0" && c <= "9") || c == "_" || c == "$") {
      return false
    }
  }
  return true
}

fn escape_ident(s: str): str {
  if is_valid_ident(s) { return s }
  return "\"" + s.replace("\"", "\"\"") + "\""
}

fn escape_literal(v): str {
  if v == null { return "NULL" }
  s = str(v)
  has_bs = s.has("\\")
  esc = s.replace("'", "''")
  if has_bs {
    esc = esc.replace("\\", "\\\\")
    return "E'" + esc + "'"
  }
  return "'" + esc + "'"
}

fn format_sql(fmt: str, args: list): str {
  n = fmt.len
  out = ""
  arg_i = 0
  i = 0
  for _k in 0..n {
    if i >= n { break }
    c = fmt.slice(i, i + 1)
    if c == "%" && i + 1 < n {
      nx = fmt.slice(i + 1, i + 2)
      if nx == "%" {
        out = out + "%"
        i += 2
        continue
      }
      if nx == "s" || nx == "I" || nx == "L" {
        val = arg_i < args.len ? args[arg_i] : null
        arg_i += 1
        if nx == "s" {
          out = out + (val == null ? "" : str(val))
        } else if nx == "I" {
          out = out + escape_ident(str(val))
        } else {
          out = out + escape_literal(val)
        }
        i += 2
        continue
      }
    }
    out = out + c
    i += 1
  }
  return out
}

view ident(s: str): str = escape_ident(s)
view literal(v): str = escape_literal(v)
view format(fmt: str, args: list): str = format_sql(fmt, args)

state ready {
  on build_query(fmt: str, args: list) -> done(format_sql(fmt, args))
}

final state done(sql)
