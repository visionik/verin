/// Port of janl/mustache.js (MIT License) — Logic-Less {{Mustache}} Template Engine.
/// Upstream: https://github.com/janl/mustache.js/blob/master/mustache.js
///
/// Supports `{{name}}` (HTML-escaped), `{{{raw}}}` & `{{&raw}}` (unescaped),
/// `{{!comment}}`, `{{#section}}...{{/section}}` (truthy, object scope, list iteration
/// with `{{.}}`), `{{^inverted}}...{{/inverted}}`, and dotted paths (`user.name`).
///
/// OG Bugs/Issues Fixed in StateScript:
/// 1. Replaces RegExp tokenizer with linear indexOf/slice renderer (zero ReDoS risk).
/// 2. Prototype-safe lookup blocks `__proto__`/`constructor`/`prototype` template escapes!

fn escape_html(s: str): str {
  out = s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
  out = out.replace("\"", "&quot;").replace("'", "&#39;").replace("/", "&#x2F;")
  return out.replace("`", "&#x60;").replace("=", "&#x3D;")
}

fn is_unsafe_key(k: str): bool {
  return k == "__proto__" || k == "constructor" || k == "prototype"
}

fn lookup_in(ctx, path: str) {
  if path == "." { return ctx }
  if ctx == null { return null }
  parts = path.split(".")
  cur = ctx
  for p in parts {
    if cur == null || is_unsafe_key(p) { return null }
    if cur.has(p) { cur = cur[p] } else { return null }
  }
  return cur
}

fn resolve_var(stack: list, path: str) {
  n = stack.len
  for offset in 0..n {
    ctx = stack[n - 1 - offset]
    v = lookup_in(ctx, path)
    if v != null { return v }
  }
  return null
}

fn is_truthy(v): bool {
  if v == null || v == false || v == 0 || v == "" { return false }
  if json.encode(v) == "[]" { return false }
  return true
}

fn render_tmpl(tmpl: str, stack: list): str {
  out = ""
  n = tmpl.len
  pos = 0
  for _step in 0..4000 {
    if pos >= n { return out }
    open = tmpl.indexOf("{{", pos)
    if open < 0 {
      return out + tmpl.slice(pos)
    }
    out = out + tmpl.slice(pos, open)

    // Triple mustache {{{raw}}}
    if open + 2 < n && tmpl.slice(open + 2, open + 3) == "{" {
      close3 = tmpl.indexOf("}}}", open + 3)
      if close3 < 0 { return out + tmpl.slice(open) }
      key = tmpl.slice(open + 3, close3).trim()
      v = resolve_var(stack, key)
      if v != null { out = out + str(v) }
      pos = close3 + 3
    } else {
      close2 = tmpl.indexOf("}}", open + 2)
      if close2 < 0 { return out + tmpl.slice(open) }
      inner = tmpl.slice(open + 2, close2).trim()
      pos = close2 + 2

      if inner == "" || inner.starts("!") {
        // comment or empty tag
      } else if inner.starts("&") {
        key = inner.slice(1).trim()
        v = resolve_var(stack, key)
        if v != null { out = out + str(v) }
      } else if inner.starts("#") || inner.starts("^") {
        inverted = inner.starts("^")
        sec_name = inner.slice(1).trim()
        end_tag = "{{/" + sec_name + "}}"
        end_pos = tmpl.indexOf(end_tag, pos)
        if end_pos < 0 { return out }
        body = tmpl.slice(pos, end_pos)
        pos = end_pos + end_tag.len
        val = resolve_var(stack, sec_name)

        if inverted {
          if !is_truthy(val) {
            out = out + render_tmpl(body, stack)
          }
        } else if is_truthy(val) {
          if json.encode(val).starts("[") {
            for item in val {
              out = out + render_tmpl(body, [...stack, item])
            }
          } else if val == true {
            out = out + render_tmpl(body, stack)
          } else {
            out = out + render_tmpl(body, [...stack, val])
          }
        }
      } else {
        v = resolve_var(stack, inner)
        if v != null { out = out + escape_html(str(v)) }
      }
    }
  }
  return out
}

view render(tmpl: str, data: record): str = render_tmpl(tmpl, [data])

state ready {
  on compile_render(tmpl: str, data: record) -> done(render_tmpl(tmpl, [data]))
}

final state done(output)
