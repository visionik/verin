/// Port of dangmai/escape-latex (MIT License) — O(n) Single-Pass LaTeX Special-Char Escaper.
/// Upstream: https://github.com/dangmai/escape-latex/blob/master/src/index.js
///
/// OG Performance Bug Fixed in StateScript:
/// 1. OG slices `runningStr = runningStr.slice(1)` and loops over all 10 escape keys on
///    EVERY character (O(n^2) string copies + O(10n) comparisons!).
/// 2. StateScript scans in a single O(n) pass using O(1) LLVM `switch i32` char dispatch,
///    with optional `preserve_fmt` mode for spaces/tabs/newlines.

fn escape_tex(s: str, preserve_fmt: bool): str {
  n = s.len
  out = ""
  i = 0
  for _k in 0..n {
    if i >= n { break }
    ch = s.slice(i, i + 1)
    if preserve_fmt && ch == "\r" && i + 1 < n && s.slice(i + 1, i + 2) == "\n" {
      out = out + "\\newline{}"
      i += 2
      continue
    }
    rep = match ch {
      "{" => "\\{",
      "}" => "\\}",
      "\\" => "\\textbackslash{}",
      "#" => "\\#",
      "$" => "\\$",
      "%" => "\\%",
      "&" => "\\&",
      "^" => "\\textasciicircum{}",
      "_" => "\\_",
      "~" => "\\textasciitilde{}",
      _ => "",
    }
    if rep != "" {
      out = out + rep
    } else if preserve_fmt && ch == " " {
      out = out + "~"
    } else if preserve_fmt && ch == "\t" {
      out = out + "\\qquad{}"
    } else if preserve_fmt && ch == "\n" {
      out = out + "\\newline{}"
    } else {
      out = out + ch
    }
    i += 1
  }
  return out
}

view escape(s: str, preserve_fmt: bool = false): str = escape_tex(s, preserve_fmt)

state ready {
  on sanitize(s: str) -> done(escape_tex(s, false))
}

final state done(latex)
