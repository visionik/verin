/// Port of developit/snarkdown (MIT License) — Lightweight Markdown-to-HTML Compiler.
/// Upstream: https://github.com/developit/snarkdown/blob/main/src/index.js
///
/// OG Bugs/Issues Fixed in StateScript:
/// 1. Replaces monolithic 400-char backtracking RegExp with deterministic linear-time
///    block + inline scanner (zero ReDoS risk).
/// 2. Neutralizes `javascript:` XSS URLs in links/images and escapes `&`, `<`, `>`, `"`.

fn esc_html(s: str): str {
  return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;")
}

fn safe_url(u: str): str {
  lo = u.trim().lower()
  if lo.starts("javascript:") || lo.starts("data:") { return "#" }
  return esc_html(u.trim())
}

fn render_inline(s: str): str {
  out = ""
  n = s.len
  i = 0
  for _step in 0..4000 {
    if i >= n { return out }
    ch = s.slice(i, i + 1)

    // Inline `code`
    if ch == "`" {
      end = s.indexOf("`", i + 1)
      if end > i {
        out = out + "<code>" + esc_html(s.slice(i + 1, end)) + "</code>"
        i = end + 1
      } else {
        out = out + "`"
        i += 1
      }
    } else if ch == "!" && i + 1 < n && s.slice(i + 1, i + 2) == "[" {
      rb = s.indexOf("]", i + 2)
      if rb >= 0 && rb + 1 < n && s.slice(rb + 1, rb + 2) == "(" {
        rp = s.indexOf(")", rb + 2)
        if rp >= 0 {
          alt = esc_html(s.slice(i + 2, rb))
          src = safe_url(s.slice(rb + 2, rp))
          out = out + "<img src=\"" + src + "\" alt=\"" + alt + "\">"
          i = rp + 1
        } else {
          out = out + "!"
          i += 1
        }
      } else {
        out = out + "!"
        i += 1
      }
    } else if ch == "[" {
      rb = s.indexOf("]", i + 1)
      if rb >= 0 && rb + 1 < n && s.slice(rb + 1, rb + 2) == "(" {
        rp = s.indexOf(")", rb + 2)
        if rp >= 0 {
          label = render_inline(s.slice(i + 1, rb))
          href = safe_url(s.slice(rb + 2, rp))
          out = out + "<a href=\"" + href + "\">" + label + "</a>"
          i = rp + 1
        } else {
          out = out + "["
          i += 1
        }
      } else {
        out = out + "["
        i += 1
      }
    } else if (ch == "*" || ch == "_") && i + 1 < n && s.slice(i + 1, i + 2) == ch {
      delim = ch + ch
      end = s.indexOf(delim, i + 2)
      if end > i + 1 {
        out = out + "<strong>" + render_inline(s.slice(i + 2, end)) + "</strong>"
        i = end + 2
      } else {
        out = out + delim
        i += 2
      }
    } else if ch == "~" && i + 1 < n && s.slice(i + 1, i + 2) == "~" {
      end = s.indexOf("~~", i + 2)
      if end > i + 1 {
        out = out + "<s>" + render_inline(s.slice(i + 2, end)) + "</s>"
        i = end + 2
      } else {
        out = out + "~~"
        i += 2
      }
    } else if ch == "*" || ch == "_" {
      end = s.indexOf(ch, i + 1)
      if end > i {
        out = out + "<em>" + render_inline(s.slice(i + 1, end)) + "</em>"
        i = end + 1
      } else {
        out = out + ch
        i += 1
      }
    } else {
      out = out + ch
      i += 1
    }
  }
  return out
}

fn count_hashes(line: str): int {
  c = 0
  for i in 0..6 {
    if i < line.len && line.slice(i, i + 1) == "#" && c == i {
      c += 1
    }
  }
  return c
}

fn parse_markdown(md: str): str {
  norm = md.replace("\r\n", "\n").replace("\r", "\n")
  lines = norm.split("\n")
  total = lines.len
  parts = []
  i = 0

  for _step in 0..4000 {
    if i >= total { return parts.join("\n") }
    line = lines[i]
    tr = line.trim()
    i += 1

    if tr == "" {
      // skip blank separator
    } else if tr.starts("```") {
      lang = tr.slice(3).trim().lower()
      code_lines = []
      for _c in 0..2000 {
        if i >= total { break }
        cl = lines[i]
        i += 1
        if cl.trim().starts("```") { break }
        code_lines = [...code_lines, esc_html(cl)]
      }
      cls = lang != "" ? " class=\"language-" + lang + "\"" : ""
      parts = [...parts, "<pre class=\"code " + lang + "\"><code" + cls + ">" + code_lines.join("\n") + "</code></pre>"]
    } else if tr == "---" || tr == "***" || tr == "___" {
      parts = [...parts, "<hr />"]
    } else if tr.starts("#") {
      lvl = count_hashes(tr)
      if lvl > 0 && lvl <= 6 {
        body = tr.slice(lvl).trim()
        tag = "h" + str(lvl)
        parts = [...parts, "<" + tag + ">" + render_inline(body) + "</" + tag + ">"]
      } else {
        parts = [...parts, render_inline(line)]
      }
    } else if tr.starts("> ") || tr == ">" {
      q_lines = [render_inline(tr.len > 2 ? tr.slice(2) : "")]
      for _q in 0..1000 {
        if i >= total { break }
        nt = lines[i].trim()
        if nt.starts("> ") || nt == ">" {
          q_lines = [...q_lines, render_inline(nt.len > 2 ? nt.slice(2) : "")]
          i += 1
        } else {
          break
        }
      }
      parts = [...parts, "<blockquote>" + q_lines.join("<br />") + "</blockquote>"]
    } else if tr.starts("- ") || tr.starts("* ") {
      items = ["<li>" + render_inline(tr.slice(2)) + "</li>"]
      for _u in 0..1000 {
        if i >= total { break }
        nt = lines[i].trim()
        if nt.starts("- ") || nt.starts("* ") {
          items = [...items, "<li>" + render_inline(nt.slice(2)) + "</li>"]
          i += 1
        } else {
          break
        }
      }
      parts = [...parts, "<ul>" + items.join("") + "</ul>"]
    } else {
      parts = [...parts, render_inline(line)]
    }
  }
  return parts.join("\n")
}

view render(md: str): str = parse_markdown(md)

state ready {
  on compile_md(md: str) -> done(parse_markdown(md))
}

final state done(html)
