/// Port of ljharb/shell-quote (MIT License) — POSIX Shell Tokenizer & Safe Argument Quoter.
/// Upstream: https://github.com/ljharb/shell-quote/blob/main/{parse,quote}.js
///
/// OG Bugs/Issues Fixed in StateScript:
/// 1. Replaces OG's complex multi-regex chunker & `Math.random()` sentinel hack
///    (source of CVE-2021-42740) with a deterministic single-pass finite-state lexer.
/// 2. Supports single quotes `'...'`, double quotes `"..."` with `\"`/`\\`/`\$` & `$VAR`/`${VAR}`
///    env substitution, backslash escapes, shell control ops (`&&`, `||`, `|`, `>>`, `>`, `<`, `;`, `&`),
///    and `#` comments.
/// 3. `quote(args)` safely single-quotes or escapes shell metacharacters without injection.

fn is_ws(ch: str): bool {
  return ch == " " || ch == "\t" || ch == "\n" || ch == "\r"
}

fn is_ident_ch(ch: str): bool {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9") || ch == "_"
}

fn is_op_start(ch: str): bool {
  return ch == "|" || ch == "&" || ch == ";" || ch == ">" || ch == "<" || ch == "(" || ch == ")"
}

fn parse_shell(cmd: str, env: record): list {
  n = cmd.len
  out = []
  i = 0
  for _outer in 0..n {
    if i >= n { break }
    ch = cmd.slice(i, i + 1)
    if is_ws(ch) {
      i += 1
      continue
    }
    if ch == "#" {
      out = [...out, { comment: cmd.slice(i + 1, n) }]
      break
    }
    if is_op_start(ch) {
      two = i + 1 < n ? cmd.slice(i, i + 2) : ""
      if two == "&&" || two == "||" || two == ">>" || two == ";;" || two == "|&" || two == ">&" || two == "<&" {
        out = [...out, { op: two }]
        i += 2
      } else {
        out = [...out, { op: ch }]
        i += 1
      }
      continue
    }
    // Parse word token with mixed quoting & env interpolation
    tok = ""
    quote = ""
    is_glob = false
    for _tok in 0..n {
      if i >= n { break }
      c = cmd.slice(i, i + 1)
      if quote == "" {
        if is_ws(c) || is_op_start(c) { break }
        if c == "'" || c == "\"" {
          quote = c
          i += 1
        } else if c == "\\" {
          i += 1
          if i < n {
            tok = tok + cmd.slice(i, i + 1)
            i += 1
          }
        } else if c == "$" {
          i += 1
          if i < n && cmd.slice(i, i + 1) == "{" {
            i += 1
            vstart = i
            for _v in 0..n {
              if i >= n || cmd.slice(i, i + 1) == "}" { break }
              i += 1
            }
            vname = cmd.slice(vstart, i)
            if i < n { i += 1 }
            if env.has(vname) { tok = tok + str(env[vname]) }
          } else {
            vstart = i
            for _v in 0..n {
              if i >= n || !is_ident_ch(cmd.slice(i, i + 1)) { break }
              i += 1
            }
            vname = cmd.slice(vstart, i)
            if vname == "" {
              tok = tok + "$"
            } else if env.has(vname) {
              tok = tok + str(env[vname])
            }
          }
        } else {
          if c == "*" || c == "?" { is_glob = true }
          tok = tok + c
          i += 1
        }
      } else if quote == "'" {
        if c == "'" {
          quote = ""
        } else {
          tok = tok + c
        }
        i += 1
      } else {
        if c == "\"" {
          quote = ""
          i += 1
        } else if c == "\\" {
          i += 1
          if i < n {
            nx = cmd.slice(i, i + 1)
            if nx == "\"" || nx == "\\" || nx == "$" {
              tok = tok + nx
            } else {
              tok = tok + "\\" + nx
            }
            i += 1
          }
        } else if c == "$" {
          i += 1
          if i < n && cmd.slice(i, i + 1) == "{" {
            i += 1
            vstart = i
            for _v in 0..n {
              if i >= n || cmd.slice(i, i + 1) == "}" { break }
              i += 1
            }
            vname = cmd.slice(vstart, i)
            if i < n { i += 1 }
            if env.has(vname) { tok = tok + str(env[vname]) }
          } else {
            vstart = i
            for _v in 0..n {
              if i >= n || !is_ident_ch(cmd.slice(i, i + 1)) { break }
              i += 1
            }
            vname = cmd.slice(vstart, i)
            if vname == "" {
              tok = tok + "$"
            } else if env.has(vname) {
              tok = tok + str(env[vname])
            }
          }
        } else {
          tok = tok + c
          i += 1
        }
      }
    }
    if is_glob {
      out = [...out, { op: "glob", pattern: tok }]
    } else {
      out = [...out, tok]
    }
  }
  return out
}

fn quote_one(s: str): str {
  if s == "" { return "''" }
  needs_quote = false
  has_sq = false
  for i in 0..s.len {
    c = s.slice(i, i + 1)
    if c == "'" {
      has_sq = true
      needs_quote = true
    } else if is_ws(c) || is_op_start(c) || c == "\"" || c == "\\" || c == "$" || c == "`" || c == "!" || c == "*" || c == "?" || c == "#" {
      needs_quote = true
    }
  }
  if !needs_quote { return s }
  if !has_sq { return "'" + s + "'" }
  return "'" + s.replace("'", "'\"'\"'") + "'"
}

fn quote_args(args: list): str {
  out = ""
  for i in 0..args.len {
    if i > 0 { out = out + " " }
    out = out + quote_one(str(args[i]))
  }
  return out
}

view parse(cmd: str, env: record = {}): list = parse_shell(cmd, env)
view quote(args: list): str = quote_args(args)

state ready {
  on tokenize(cmd: str, env: record) -> done(parse_shell(cmd, env))
}

final state done(tokens)
