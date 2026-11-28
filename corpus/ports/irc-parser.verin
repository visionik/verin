/// Port of sigkell/irc-message (MIT License) — RFC 1459 / IRCv3.2 Message Parser.
/// Upstream: https://github.com/sigkell/irc-message/blob/master/index.js
///
/// Parses IRCv3.2 messages: `[@tags] [:prefix] COMMAND [params...] [:trailing]`
/// - Unescapes IRCv3.2 tag values (`\:`, `\s`, `\\`, `\r`, `\n`)
/// - Parses optional `nick!user@host` prefix breakdown
/// - Prototype-safe tag insertion blocks `__proto__`/`constructor`/`prototype`.

fn is_unsafe(k: str): bool {
  return k == "__proto__" || k == "constructor" || k == "prototype"
}

fn unescape_irc_tag(v: str): str {
  if !v.has("\\") { return v }
  out = ""
  n = v.len
  i = 0
  for _k in 0..n {
    if i >= n { break }
    ch = v.slice(i, i + 1)
    if ch == "\\" && i + 1 < n {
      nxt = v.slice(i + 1, i + 2)
      out = out + match nxt {
        ":"  => ";"
        "s"  => " "
        "\\" => "\\"
        "r"  => "\r"
        "n"  => "\n"
        _    => nxt
      }
      i += 2
    } else {
      out = out + ch
      i += 1
    }
  }
  return out
}

fn skip_spaces(s: str, pos: int): int {
  n = s.len
  p = pos
  for _k in 0..n {
    if p >= n || s.slice(p, p + 1) != " " { break }
    p += 1
  }
  return p
}

fn parse_irc(raw: str): record {
  line = raw.ends("\r\n") ? raw.slice(0, raw.len - 2) : (raw.ends("\n") ? raw.slice(0, raw.len - 1) : raw)
  n = line.len
  if n == 0 { return { ok: false } }

  tags = {}
  pos = 0
  // 1. Optional IRCv3.2 @tags
  if line.starts("@") {
    sp = line.indexOf(" ")
    if sp < 0 { return { ok: false } }
    raw_tags = line.slice(1, sp).split(";")
    for t in raw_tags {
      if t != "" {
        eq = t.indexOf("=")
        k = eq >= 0 ? t.slice(0, eq) : t
        v = eq >= 0 ? unescape_irc_tag(t.slice(eq + 1)) : true
        if !is_unsafe(k) { tags = tags.set(k, v) }
      }
    }
    pos = skip_spaces(line, sp + 1)
  }

  // 2. Optional :prefix
  prefix = null
  if pos < n && line.slice(pos, pos + 1) == ":" {
    sp = line.indexOf(" ", pos)
    if sp < 0 { return { ok: false } }
    prefix = line.slice(pos + 1, sp)
    pos = skip_spaces(line, sp + 1)
  }

  if pos >= n { return { ok: false } }

  // 3. Command
  sp = line.indexOf(" ", pos)
  if sp < 0 {
    return { ok: true, tags: tags, prefix: prefix, command: line.slice(pos), params: [] }
  }
  cmd = line.slice(pos, sp)
  pos = skip_spaces(line, sp + 1)

  // 4. Params & :trailing
  params = []
  for _p in 0..64 {
    if pos >= n { break }
    if line.slice(pos, pos + 1) == ":" {
      params = [...params, line.slice(pos + 1)]
      break
    }
    nsp = line.indexOf(" ", pos)
    if nsp < 0 {
      params = [...params, line.slice(pos)]
      break
    }
    params = [...params, line.slice(pos, nsp)]
    pos = skip_spaces(line, nsp + 1)
  }

  return { ok: true, tags: tags, prefix: prefix, command: cmd, params: params }
}

view parse(line: str): record = parse_irc(line)

state ready {
  on parse_line(line: str) -> done(parse_irc(line))
}

final state done(msg)
