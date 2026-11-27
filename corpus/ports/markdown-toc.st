/// GitHub-Flavored Markdown Table-of-Contents & Anchor Slug Generator (MIT License).
/// Extracts ATX headings (`#`..`######`), skips fenced code blocks (` ``` ` / `~~~`),
/// generates GitHub-compatible lowercase hyphenated slugs with duplicate disambiguation (`-1`, `-2`).

fn slugify(text: str): str {
  lo = text.trim().lower()
  out = ""
  for i in 0..lo.len {
    c = lo.charCode(i)
    if (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c == 45 {
      out = out + lo.slice(i, i + 1)
    } else if c == 32 {
      out = out + "-"
    }
  }
  return out
}

fn extract_toc(md: str): list {
  lines = md.split("\n")
  out = []
  seen = {}
  in_fence = false
  for raw in lines {
    line = raw.trim()
    if line.starts("```") || line.starts("~~~") {
      in_fence = !in_fence
      continue
    }
    if in_fence || !line.starts("#") { continue }
    lvl = 0
    for i in 0..line.len {
      if line.charCode(i) == 35 && lvl < 6 { lvl += 1 } else { break }
    }
    if lvl == 0 || lvl >= line.len || line.charCode(lvl) != 32 { continue }
    title = line.slice(lvl + 1).trim()
    if title == "" { continue }
    base = slugify(title)
    slug = base
    if seen.has(base) {
      cnt = seen[base]
      seen = seen.set(base, cnt + 1)
      slug = base + "-" + str(cnt)
    } else {
      seen = seen.set(base, 1)
    }
    out = [...out, { level: lvl, title: title, slug: slug }]
  }
  return out
}

view toc(md: str): list = extract_toc(md)

state ready {
  on extract(md: str) -> done(extract_toc(md))
}

final state done(headings)
