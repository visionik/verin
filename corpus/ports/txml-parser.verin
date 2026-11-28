/// Port of TobiasNickel/tXml (MIT License) — Lightweight Recursive XML/HTML DOM Parser.
/// Upstream: https://github.com/TobiasNickel/tXml/blob/master/src/tXml.js
///
/// Pure recursive XML/HTML DOM parser with explicit cursor state:
/// - Produces `{ tagName, attributes, children }` DOM trees matching tXml.
/// - Handles nested elements, self-closing tags (`<img src="x"/>`), quoted & single-quoted
///   attributes, `<!-- comments -->`, and `<![CDATA[...]]>` sections.
/// - Enforces `max_depth = 32` (prevents billion-laughs / deep-nesting stack DoS) and blocks
///   prototype-polluting attribute names (`__proto__`, `constructor`, `prototype`).

fn is_name_stop(c: str): bool {
  return c == " " || c == "\t" || c == "\n" || c == "\r" || c == ">" || c == "/" || c == "="
}

fn is_safe_attr(k: str): bool {
  return k != "" && k != "__proto__" && k != "constructor" && k != "prototype"
}

fn find_from(s: str, needle: str, start: int): int {
  n = s.len
  m = needle.len
  if m == 0 || start + m > n { return -1 }
  first = needle.slice(0, 1)
  lim = n - m + 1
  for i in start..lim {
    if s.slice(i, i + 1) == first {
      if m == 1 || s.slice(i, i + m) == needle { return i }
    }
  }
  return -1
}

fn parse_children(xml: str, start_pos: int, parent_tag: str, depth: int): record {
  n = xml.len
  pos = start_pos
  children = []
  if depth > 32 { return { ok: false, children: [], next: pos } }
  for _step in 0..n {
    if pos >= n { break }
    ch = xml.slice(pos, pos + 1)
    if ch != "<" {
      lt = find_from(xml, "<", pos)
      end_t = lt < 0 ? n : lt
      txt = xml.slice(pos, end_t).trim()
      if txt != "" { children = [...children, txt] }
      pos = end_t
      continue
    }
    if pos + 1 >= n { break }
    nx = xml.slice(pos + 1, pos + 2)
    if nx == "/" {
      gt = find_from(xml, ">", pos + 2)
      if gt < 0 { return { ok: false, children: children, next: n } }
      close_tag = xml.slice(pos + 2, gt).trim()
      if parent_tag != "" && close_tag != parent_tag {
        return { ok: false, children: children, next: gt + 1 }
      }
      return { ok: true, children: children, next: gt + 1 }
    }
    if nx == "!" {
      if pos + 3 < n && xml.slice(pos + 2, pos + 4) == "--" {
        ce = find_from(xml, "-->", pos + 4)
        pos = ce < 0 ? n : ce + 3
        continue
      }
      if pos + 8 < n && xml.slice(pos + 2, pos + 9) == "[CDATA[" {
        ce = find_from(xml, "]]>", pos + 9)
        if ce < 0 {
          children = [...children, xml.slice(pos + 9, n)]
          pos = n
        } else {
          children = [...children, xml.slice(pos + 9, ce)]
          pos = ce + 3
        }
        continue
      }
      gt = find_from(xml, ">", pos + 2)
      pos = gt < 0 ? n : gt + 1
      continue
    }
    if nx == "?" {
      pe = find_from(xml, "?>", pos + 2)
      pos = pe < 0 ? n : pe + 2
      continue
    }
    // Parse element opening tag
    pos += 1
    tstart = pos
    for _tn in 0..n {
      if pos >= n || is_name_stop(xml.slice(pos, pos + 1)) { break }
      pos += 1
    }
    tag = xml.slice(tstart, pos)
    attrs = {}
    self_close = false
    for _at in 0..n {
      if pos >= n { break }
      c = xml.slice(pos, pos + 1)
      if c == ">" { pos += 1; break }
      if c == "/" {
        self_close = true
        pos += 1
        if pos < n && xml.slice(pos, pos + 1) == ">" { pos += 1 }
        break
      }
      if c == " " || c == "\t" || c == "\n" || c == "\r" { pos += 1; continue }
      // Attribute name
      astart = pos
      for _an in 0..n {
        if pos >= n || is_name_stop(xml.slice(pos, pos + 1)) { break }
        pos += 1
      }
      aname = xml.slice(astart, pos)
      // Skip whitespace before '='
      for _aw in 0..n {
        if pos >= n { break }
        ws = xml.slice(pos, pos + 1)
        if ws == " " || ws == "\t" { pos += 1 } else { break }
      }
      aval = ""
      if pos < n && xml.slice(pos, pos + 1) == "=" {
        pos += 1
        for _aw2 in 0..n {
          if pos >= n { break }
          ws = xml.slice(pos, pos + 1)
          if ws == " " || ws == "\t" { pos += 1 } else { break }
        }
        if pos < n {
          q = xml.slice(pos, pos + 1)
          if q == "\"" || q == "'" {
            pos += 1
            vstart = pos
            vq = find_from(xml, q, pos)
            if vq < 0 {
              aval = xml.slice(vstart, n)
              pos = n
            } else {
              aval = xml.slice(vstart, vq)
              pos = vq + 1
            }
          }
        }
      }
      if is_safe_attr(aname) { attrs = attrs.set(aname, aval) }
    }
    el_children = []
    if !self_close && tag != "img" && tag != "br" && tag != "input" && tag != "meta" && tag != "link" && tag != "hr" {
      sub = parse_children(xml, pos, tag, depth + 1)
      if !sub.ok { return sub }
      el_children = sub.children
      pos = sub.next
    }
    children = [...children, { tagName: tag, attributes: attrs, children: el_children }]
  }
  return { ok: true, children: children, next: pos }
}

view parse(xml: str): record = parse_children(xml, 0, "", 0)

state ready {
  on decode(xml: str) -> done(parse_children(xml, 0, "", 0))
}

final state done(dom)
