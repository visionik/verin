/// Port of motdotla/dotenv (BSD-2-Clause License) — Structured `.env` Parser.
/// Upstream: https://github.com/motdotla/dotenv/blob/master/lib/main.js
///
/// OG Bugs/Issues Fixed in StateScript:
/// 1. Prototype pollution safety: OG returns a plain `{}` object where `__proto__` or
///    `constructor` keys can touch Object.prototype; fixed via `.set()` guard.
/// 2. Double-quoted escape bug: OG ran naive `.replace(/\\n/g, '\n')`, turning `\\n`
///    (escaped backslash + n) into `\ + newline`! Fixed with single-pass escape scanner
///    supporting `\\`, `\n`, `\r`, `\t`, and `\"`.

fn unescape_double(s: str): str {
  out = ""
  i = 0
  n = s.len
  for _step in 0..10000 {
    if i >= n { return out }
    ch = s.slice(i, i + 1)
    if ch == "\\" && i + 1 < n {
      nxt = s.slice(i + 1, i + 2)
      out = out + match nxt {
        "n"  => "\n"
        "r"  => "\r"
        "t"  => "\t"
        "\"" => "\""
        "\\" => "\\"
        _    => "\\" + nxt
      }
      i += 2
    } else {
      out = out + ch
      i += 1
    }
  }
  return out
}

fn count_backslashes(s: str, idx: int): int {
  if idx < 0 || s.slice(idx, idx + 1) != "\\" { return 0 }
  return 1 + count_backslashes(s, idx - 1)
}

fn find_unescaped_quote(body: str, q: str, pos: int): int {
  idx = body.indexOf(q, pos)
  if idx == -1 { return -1 }
  if count_backslashes(body, idx - 1) % 2 == 0 { return idx }
  return find_unescaped_quote(body, q, idx + 1)
}

fn read_quoted(raw_lines: list, start_i: int, body: str, q: str): record {
  found = find_unescaped_quote(body, q, 0)
  if found >= 0 {
    return { val: body.slice(0, found), next_i: start_i }
  }
  if start_i >= raw_lines.len {
    return { val: body, next_i: start_i }
  }
  rest = read_quoted(raw_lines, start_i + 1, raw_lines[start_i], q)
  return { val: body + "\n" + rest.val, next_i: rest.next_i }
}

fn strip_unquoted_comment(val: str): str {
  hash = val.indexOf("#")
  if hash >= 0 { return val.slice(0, hash).trim() }
  return val.trim()
}

fn parse_dotenv(src: str): record {
  out = {}
  norm = src.replace("\r\n", "\n").replace("\r", "\n")
  raw_lines = norm.split("\n")
  i = 0
  total = raw_lines.len

  for _step in 0..10000 {
    if i >= total { return out }
    line = raw_lines[i].trim()
    i += 1

    if line != "" && !line.starts("#") {
      if line.starts("export ") || line.starts("export\t") {
        line = line.slice(6).trim()
      }
      eq = line.indexOf("=")
      if eq > 0 {
        key = line.slice(0, eq).trim()
        if key.matches("^[A-Za-z0-9_.-]+$") {
          rest = line.slice(eq + 1).trim()
          if rest.starts("\"") || rest.starts("'") || rest.starts("`") {
            q = rest.slice(0, 1)
            qres = read_quoted(raw_lines, i, rest.slice(1), q)
            i = qres.next_i
            val = q == "\"" ? unescape_double(qres.val) : qres.val
            out = out.set(key, val)
          } else {
            out = out.set(key, strip_unquoted_comment(rest))
          }
        }
      }
    }
  }
  return out
}

view parse(src: str): record = parse_dotenv(src)

state ready {
  on parse_env(src: str) -> done(parse_dotenv(src))
}

final state done(env)
