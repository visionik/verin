/// Port of lukeed/mri (MIT License) — Fast CLI argument parser.
/// Upstream: https://github.com/lukeed/mri/blob/master/src/index.js
///
/// OG Bugs/Issues Fixed in StateScript:
/// 1. Prototype pollution safety: blocks `__proto__`, `constructor`, `prototype` flag names.
/// 2. Explicit empty assignment (`--foo=`) yields `""` instead of swallowing the next argv token.

fn is_unsafe_key(k: str): bool {
  return k == "__proto__" || k == "constructor" || k == "prototype"
}

fn is_numeric_str(s: str): bool {
  if s.len == 0 { return false }
  return s.matches("^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$")
}

fn coerce_val(raw, force_str: bool, force_bool: bool) {
  if force_str {
    if raw == null || raw == true { return "" }
    return str(raw)
  }
  if raw == true || raw == false { return raw }
  s = str(raw)
  if force_bool {
    if s == "false" { return false }
    if s == "true" { return true }
    return s != ""
  }
  if is_numeric_str(s) {
    if s.has(".") { return float(s) }
    return int(s)
  }
  return s
}

fn list_has(xs: list, target: str): bool {
  for x in xs {
    if x == target { return true }
  }
  return false
}

fn put_flag(out: record, key: str, val): record {
  if is_unsafe_key(key) { return out }
  if !out.has(key) { return out.set(key, val) }
  old = out[key]
  // Preserve repeated flags as a list (works whether old is already list or scalar)
  if old == null { return out.set(key, val) }
  return out.set(key, [...(json.encode(old).starts("[") ? old : [old]), val])
}

fn parse_argv(args: list, opts: record): record {
  bools = opts.has("boolean") && opts.boolean != null ? opts.boolean : []
  strs = opts.has("string") && opts.string != null ? opts.string : []
  aliases = opts.has("alias") && opts.alias != null ? opts.alias : {}
  defaults = opts.has("default") && opts.default != null ? opts.default : {}

  pos = []
  out = {}
  n = args.len
  i = 0

  for _step in 0..n {
    if i < n {
      arg = str(args[i])
      i += 1

      if arg == "--" {
        for j in i..n { pos = [...pos, args[j]] }
        i = n
      } else if !arg.starts("-") || arg == "-" {
        pos = [...pos, arg]
      } else if arg.starts("--no-") {
        key = arg.slice(5)
        if !is_unsafe_key(key) { out = out.set(key, false) }
      } else if arg.starts("--") {
        body = arg.slice(2)
        eq = body.indexOf("=")
        if eq >= 0 {
          key = body.slice(0, eq)
          raw = body.slice(eq + 1)
          val = coerce_val(raw, list_has(strs, key), list_has(bools, key))
          out = put_flag(out, key, val)
        } else {
          key = body
          is_b = list_has(bools, key)
          if !is_b && i < n && !str(args[i]).starts("-") {
            raw = args[i]
            i += 1
            val = coerce_val(raw, list_has(strs, key), false)
            out = put_flag(out, key, val)
          } else {
            val = coerce_val(true, list_has(strs, key), is_b)
            out = put_flag(out, key, val)
          }
        }
      } else {
        body = arg.slice(1)
        eq = body.indexOf("=")
        if eq >= 0 {
          key = body.slice(0, eq)
          raw = body.slice(eq + 1)
          val = coerce_val(raw, list_has(strs, key), list_has(bools, key))
          out = put_flag(out, key, val)
        } else {
          blen = body.len
          for k in 0..blen {
            ch = body.slice(k, k + 1)
            is_last = k + 1 == blen
            is_b = list_has(bools, ch)
            if is_last && !is_b && i < n && !str(args[i]).starts("-") {
              raw = args[i]
              i += 1
              val = coerce_val(raw, list_has(strs, ch), false)
              out = put_flag(out, ch, val)
            } else {
              val = coerce_val(true, list_has(strs, ch), is_b)
              out = put_flag(out, ch, val)
            }
          }
        }
      }
    }
  }

  for ent in defaults | entries {
    if !out.has(ent.key) && !is_unsafe_key(ent.key) {
      out = out.set(ent.key, ent.value)
    }
  }

  for ent in aliases | entries {
    src_k = ent.key
    tgt_k = str(ent.value)
    if out.has(src_k) && !out.has(tgt_k) && !is_unsafe_key(tgt_k) {
      out = out.set(tgt_k, out[src_k])
    } else if out.has(tgt_k) && !out.has(src_k) && !is_unsafe_key(src_k) {
      out = out.set(src_k, out[tgt_k])
    }
  }

  return out.set("_", pos)
}

view parse(args: list, opts: record): record = parse_argv(args, opts)

state ready {
  on parse_cli(args: list, opts: record) -> done(parse_argv(args, opts))
}

final state done(parsed)
