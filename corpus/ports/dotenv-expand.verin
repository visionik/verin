/// Port of motdotla/dotenv-expand (BSD-2-Clause License) — Balanced-Brace Variable Expander.
/// Upstream: https://github.com/motdotla/dotenv-expand/blob/master/lib/main.js
///
/// Zero-RegExp balanced-brace environment variable interpolation engine:
/// - Expands `$VAR`, `${VAR}`, `${VAR:-default}`, `${VAR-default}`, and unescapes `\$`
/// - Supports arbitrary nested `${A:-${B:-fallback}}` (fixes OG's hardcoded 3-level backtracking regex!)
/// - Cycle-safe max depth (`depth <= 12`) prevents infinite recursion on `A=$B; B=$A`.

fn is_var_char(c: int): bool {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c == 95 || c == 46
}

fn find_matching_brace(s: str, open_idx: int): int {
  depth = 1
  n = s.len
  i = open_idx + 1
  for _k in 0..n {
    if i >= n { break }
    c = s.charCode(i)
    if c == 92 && i + 1 < n {
      i += 2
    } else if c == 36 && i + 1 < n && s.charCode(i + 1) == 123 {
      depth += 1
      i += 2
    } else if c == 125 {
      depth -= 1
      if depth == 0 { return i }
      i += 1
    } else {
      i += 1
    }
  }
  return -1
}

fn interpolate_val(val: str, env: record, depth: int): str {
  if depth > 12 || !val.has("$") { return val }
  out = ""
  n = val.len
  i = 0
  for _k in 0..n {
    if i >= n { break }
    c = val.charCode(i)
    if c == 92 && i + 1 < n && val.charCode(i + 1) == 36 {
      out = out + "$"
      i += 2
    } else if c == 36 && i + 1 < n && val.charCode(i + 1) == 123 {
      close = find_matching_brace(val, i + 1)
      if close < 0 {
        out = out + "$"
        i += 1
      } else {
        expr = val.slice(i + 2, close)
        cd = expr.indexOf(":-")
        hy = expr.indexOf("-")
        k = expr
        def_val = ""
        has_def = false
        colon_dash = false
        if cd > 0 {
          k = expr.slice(0, cd)
          def_val = expr.slice(cd + 2)
          has_def = true
          colon_dash = true
        } else if hy > 0 {
          k = expr.slice(0, hy)
          def_val = expr.slice(hy + 1)
          has_def = true
        }
        resolved = ""
        if env.has(k) && env[k] != null {
          raw_v = str(env[k])
          if colon_dash && raw_v == "" {
            resolved = has_def ? interpolate_val(def_val, env, depth + 1) : ""
          } else {
            resolved = raw_v == val ? raw_v : interpolate_val(raw_v, env, depth + 1)
          }
        } else if has_def {
          resolved = interpolate_val(def_val, env, depth + 1)
        }
        out = out + resolved
        i = close + 1
      }
    } else if c == 36 && i + 1 < n && is_var_char(val.charCode(i + 1)) {
      st = i + 1
      j = st
      for _m in 0..n {
        if j >= n || !is_var_char(val.charCode(j)) { break }
        j += 1
      }
      k = val.slice(st, j)
      if env.has(k) && env[k] != null {
        raw_v = str(env[k])
        out = out + (raw_v == val ? raw_v : interpolate_val(raw_v, env, depth + 1))
      }
      i = j
    } else {
      out = out + val.slice(i, i + 1)
      i += 1
    }
  }
  return out
}

fn expand_env(parsed: record): record {
  out = {}
  ks = parsed.keys()
  for k in ks {
    kn = str(k)
    if kn != "__proto__" && kn != "constructor" && kn != "prototype" {
      out = out.set(kn, interpolate_val(str(parsed[kn]), parsed, 0))
    }
  }
  return out
}

view expand(parsed: record): record = expand_env(parsed)

state ready {
  on resolve(parsed: record) -> done(expand_env(parsed))
}

final state done(expanded)
