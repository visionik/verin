/// Port of `escape-string-regexp` (MIT License — sindresorhus/escape-string-regexp@5.0.0).
/// Escapes regex metacharacters (`|\{}()[]^$+*?.`) with `\` and `-` with `\x2d` (Unicode-safe).
/// Compiles to Wave 7 O(1) LLVM `switch i32` jump table with zero-copy fast path for clean strings!

fn escape_regexp(s: str): str {
  n = s.len
  out = ""
  seg_start = 0
  for i in 0..n {
    ch = s.slice(i, i + 1)
    esc = match ch {
      "|" => "\\|",
      "\\" => "\\\\",
      "{" => "\\{",
      "}" => "\\}",
      "(" => "\\(",
      ")" => "\\)",
      "[" => "\\[",
      "]" => "\\]",
      "^" => "\\^",
      "$" => "\\$",
      "+" => "\\+",
      "*" => "\\*",
      "?" => "\\?",
      "." => "\\.",
      "-" => "\\x2d",
      _ => "",
    }
    if esc != "" {
      if i > seg_start { out = out + s.slice(seg_start, i) }
      out = out + esc
      seg_start = i + 1
    }
  }
  if seg_start == 0 { return s }
  if seg_start < n { out = out + s.slice(seg_start, n) }
  return out
}

view escape(s: str): str = escape_regexp(s)

state ready {
  on escape(s: str) -> done(escape_regexp(s))
}

final state done(escaped)
