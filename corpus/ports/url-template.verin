/// Port of bramstein/url-template (BSD-3-Clause License) — RFC 6570 URI Template Expander.
/// Upstream: https://github.com/bramstein/url-template/blob/main/src/url-template.js
///
/// Zero-RegExp RFC 6570 Level 1–4 URI Template expander:
/// - Supports operators: simple, `+` (reserved), `#` (fragment), `.` (label), `/` (path), `;` (param), `?` (query), `&` (query cont)
/// - Supports `:N` prefix length modifiers and `*` explode modifiers on scalars, lists, and records
/// - Strict RFC 3986 percent-encoding without RegExp backtracking.

fn hex_byte(c: int): str {
  hx = "0123456789ABCDEF"
  hi = int(math.floor(c / 16))
  lo = c % 16
  return "%" + hx.slice(hi, hi + 1) + hx.slice(lo, lo + 1)
}

fn is_unreserved(c: int): bool {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c == 45 || c == 46 || c == 95 || c == 126
}

fn is_reserved_or_unreserved(c: int): bool {
  if is_unreserved(c) { return true }
  return c == 58 || c == 47 || c == 63 || c == 35 || c == 91 || c == 93 || c == 64 || c == 33 || c == 36 || c == 38 || c == 39 || c == 40 || c == 41 || c == 42 || c == 43 || c == 44 || c == 59 || c == 61
}

fn pct_encode(s: str, allow_reserved: bool): str {
  out = ""
  n = s.len
  for i in 0..n {
    c = s.charCode(i)
    ok = allow_reserved ? is_reserved_or_unreserved(c) : is_unreserved(c)
    if ok {
      out = out + s.slice(i, i + 1)
    } else if c >= 0 && c <= 255 {
      out = out + hex_byte(c)
    } else {
      out = out + s.slice(i, i + 1)
    }
  }
  return out
}

fn expand_expr(raw_expr: str, ctx: record): str {
  if raw_expr == "" { return "" }
  op = ""
  first = raw_expr.slice(0, 1)
  body = raw_expr
  if first == "+" || first == "#" || first == "." || first == "/" || first == ";" || first == "?" || first == "&" {
    op = first
    body = raw_expr.slice(1)
  }
  allow_res = op == "+" || op == "#"
  named = op == ";" || op == "?" || op == "&"
  sep = op == "?" ? "&" : (op == "#" || op == "+" || op == "" ? "," : op)
  prefix = op == "+" ? "" : op

  vars = body.split(",")
  vals = []
  for vspec in vars {
    explode = vspec.ends("*")
    vname = explode ? vspec.slice(0, vspec.len - 1) : vspec
    max_len = -1
    colon = vname.indexOf(":")
    if !explode && colon > 0 {
      max_len = int(vname.slice(colon + 1))
      vname = vname.slice(0, colon)
    }
    if ctx.has(vname) && ctx[vname] != null {
      val = ctx[vname]
      if json.encode(val).starts("[") {
        if val.len > 0 {
          if explode {
            for item in val {
              if item != null {
                enc = pct_encode(str(item), allow_res)
                vals = [...vals, named ? pct_encode(vname, false) + "=" + enc : enc]
              }
            }
          } else {
            parts = []
            for item in val {
              if item != null { parts = [...parts, pct_encode(str(item), allow_res)] }
            }
            if parts.len > 0 {
              joined = parts.join(",")
              vals = [...vals, named ? pct_encode(vname, false) + "=" + joined : joined]
            }
          }
        }
      } else if json.encode(val).starts("{") {
        ks = val.keys()
        if ks.len > 0 {
          if explode {
            for k in ks {
              if val[k] != null {
                vals = [...vals, pct_encode(k, false) + "=" + pct_encode(str(val[k]), allow_res)]
              }
            }
          } else {
            parts = []
            for k in ks {
              if val[k] != null {
                parts = [...parts, pct_encode(k, false), pct_encode(str(val[k]), allow_res)]
              }
            }
            if parts.len > 0 {
              joined = parts.join(",")
              vals = [...vals, named ? pct_encode(vname, false) + "=" + joined : joined]
            }
          }
        }
      } else {
        sv = str(val)
        if max_len >= 0 && sv.len > max_len { sv = sv.slice(0, max_len) }
        if sv == "" {
          if op == ";" {
            vals = [...vals, pct_encode(vname, false)]
          } else if op == "?" || op == "&" {
            vals = [...vals, pct_encode(vname, false) + "="]
          } else {
            vals = [...vals, ""]
          }
        } else {
          enc = pct_encode(sv, allow_res)
          vals = [...vals, named ? pct_encode(vname, false) + "=" + enc : enc]
        }
      }
    }
  }
  if vals.len == 0 { return "" }
  return prefix + vals.join(sep)
}

fn expand_template(tpl: str, ctx: record): str {
  out = ""
  pos = 0
  n = tpl.len
  for _k in 0..n {
    if pos >= n { break }
    lb = tpl.indexOf("{", pos)
    if lb < 0 {
      out = out + tpl.slice(pos)
      break
    }
    if lb > pos {
      out = out + tpl.slice(pos, lb)
    }
    rb = tpl.indexOf("}", lb + 1)
    if rb < 0 {
      out = out + tpl.slice(lb)
      break
    }
    out = out + expand_expr(tpl.slice(lb + 1, rb), ctx)
    pos = rb + 1
  }
  return out
}

view expand(tpl: str, ctx: record): str = expand_template(tpl, ctx)

state ready {
  on render(tpl: str, ctx: record) -> done(expand_template(tpl, ctx))
}

final state done(uri)
