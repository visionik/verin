/// Port of blakeembrey/change-case `title-case` (MIT License) — English Title Case Formatter.
/// Upstream: https://github.com/blakeembrey/change-case/blob/main/packages/title-case/src/index.ts
///
/// Zero-RegExp AP/Chicago English Title Case converter:
/// - Lowercases minor words (`a, an, and, as, at, by, for, in, of, on, or, the, to, ...`)
///   except when first/last in a title or immediately after sentence/colon terminators.
/// - Preserves manual-case brand names (`iPhone`, `iOS`), URLs/domains (`example.com`),
///   and capitalizes hyphenated/slash-separated sub-words cleanly.

fn is_small_word(w: str): bool {
  return match w {
    "a" | "an" | "and" | "as" | "at" | "because" | "but" | "by" | "en" | "for" => true,
    "if" | "in" | "neither" | "nor" | "of" | "on" | "only" | "or" | "over" | "per" => true,
    "so" | "some" | "than" | "that" | "the" | "to" | "up" | "upon" | "v" | "versus" => true,
    "via" | "vs" | "when" | "with" | "without" | "yet" => true,
    _ => false,
  }
}

fn is_term(c: str): bool {
  return c == "." || c == "!" || c == "?" || c == ":" || c == "\""
}

fn has_manual_case(w: str): bool {
  for i in 1..w.len {
    p = w.slice(i - 1, i)
    c = w.slice(i, i + 1)
    if p >= "a" && p <= "z" && c >= "A" && c <= "Z" { return true }
  }
  return false
}

fn cap_first(w: str): str {
  if w == "" { return "" }
  return w.slice(0, 1).upper() + w.slice(1, w.len)
}

fn format_title(src: str): str {
  if src == "" { return "" }
  words = src.split(" ")
  out = []
  new_sent = true
  last_i = words.len - 1
  for i in 0..words.len {
    tok = words[i]
    if tok == "" {
      out = [...out, ""]
      continue
    }
    last_ch = tok.slice(tok.len - 1, tok.len)
    ends_term = is_term(last_ch)
    // Preserve domains / hashtags / manual case (e.g. example.com, iPhone)
    if (tok.has(".") && !ends_term) || tok.starts("#") || has_manual_case(tok) {
      out = [...out, tok]
      new_sent = ends_term
      continue
    }
    if tok.has("-") {
      subs = tok.split("-")
      res_s = []
      for j in 0..subs.len {
        sw = subs[j]
        if j == 0 || j == subs.len - 1 || !is_small_word(sw) {
          res_s = [...res_s, cap_first(sw)]
        } else {
          res_s = [...res_s, sw]
        }
      }
      out = [...out, res_s.join("-")]
      new_sent = ends_term
      continue
    }
    if new_sent || i == last_i || ends_term || !is_small_word(tok) {
      out = [...out, cap_first(tok)]
    } else {
      out = [...out, tok]
    }
    new_sent = ends_term
  }
  return out.join(" ")
}

view title_case(src: str): str = format_title(src)

state ready {
  on format(src: str) -> done(format_title(src))
}

final state done(title)
