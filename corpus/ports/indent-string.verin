/// Port of `indent-string` (MIT License — sindresorhus/indent-string@6.0.0).
/// Indents each line of a string by `count * indent`, skipping whitespace-only lines unless
/// `include_empty` is true. O(N) zero-regex scanner; eliminates OG's `$` replacement injection quirk!

fn repeat_str(s: str, count: int): str {
  out = ""
  for _i in 0..count { out = out + s }
  return out
}

fn is_blank_line(s: str): bool {
  for i in 0..s.len {
    c = s.charCode(i)
    if c != 32 && c != 9 && c != 13 { return false }
  }
  return true
}

fn indent_string(s: str, count: int, indent: str, include_empty: bool): str {
  if count <= 0 || indent == "" { return s }
  pad = repeat_str(indent, count)
  lines = s.split("\n")
  out = ""
  for i in 0..lines.len {
    if i > 0 { out = out + "\n" }
    line = lines[i]
    if include_empty || !is_blank_line(line) {
      out = out + pad + line
    } else {
      out = out + line
    }
  }
  return out
}

view indent(s: str, count: int = 1, indent: str = " ", include_empty: bool = false): str = indent_string(s, count, indent, include_empty)

state ready {
  on format(s: str, count: int, indent: str, include_empty: bool) -> done(indent_string(s, count, indent, include_empty))
}

final state done(indented)
