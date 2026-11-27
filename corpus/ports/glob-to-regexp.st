/// Port of fitzgen/glob-to-regexp (BSD-2-Clause License) — Shell Glob to RegExp Compiler.
/// Upstream: https://github.com/fitzgen/glob-to-regexp/blob/master/index.js
///
/// Single-pass glob -> RegExp source translator supporting:
/// - Standard globs (`*`), POSIX extended globs (`?`, `[a-z]`, `{a,b,c}`), and `**` globstar.
/// - Properly escapes regex metacharacters (`/`, `$`, `^`, `+`, `.`, `(`, `)`, `=`, `!`, `|`).
/// - Uses O(1) LLVM `switch i32` character dispatch for blazing native compilation speed!

fn compile_glob(glob: str, extended: bool, globstar: bool, global_flag: bool): str {
  n = glob.len
  out = ""
  in_group = false
  i = 0
  for _k in 0..n {
    if i >= n { break }
    c = glob.slice(i, i + 1)
    if c == "*" {
      prev_slash = i == 0 || glob.slice(i - 1, i) == "/"
      stars = 1
      for _s in 0..n {
        if i + 1 < n && glob.slice(i + 1, i + 2) == "*" {
          stars += 1
          i += 1
        } else {
          break
        }
      }
      next_slash = i + 1 >= n || glob.slice(i + 1, i + 2) == "/"
      if !globstar {
        out = out + ".*"
      } else if stars > 1 && prev_slash && next_slash {
        out = out + "((?:[^/]*(?:/|$))*)"
        if i + 1 < n && glob.slice(i + 1, i + 2) == "/" { i += 1 }
      } else {
        out = out + "([^/]*)"
      }
      i += 1
      continue
    }
    if c == "," {
      out = out + (in_group ? "|" : "\\,")
      i += 1
      continue
    }
    if extended {
      if c == "?" { out = out + "."; i += 1; continue }
      if c == "[" || c == "]" { out = out + c; i += 1; continue }
      if c == "{" { in_group = true; out = out + "("; i += 1; continue }
      if c == "}" { in_group = false; out = out + ")"; i += 1; continue }
    }
    piece = match c {
      "/" | "$" | "^" | "+" | "." | "(" | ")" | "=" | "!" | "|" => "\\" + c,
      _ => c,
    }
    out = out + piece
    i += 1
  }
  return global_flag ? out : "^" + out + "$"
}

view to_regexp(glob: str, extended: bool = false, globstar: bool = false, global_flag: bool = false): str = compile_glob(glob, extended, globstar, global_flag)

state ready {
  on compile_pattern(glob: str, extended: bool, globstar: bool) -> done(compile_glob(glob, extended, globstar, false))
}

final state done(pattern)
