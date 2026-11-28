/// Port of `specificity` (MIT License — keeganstreet/specificity).
/// W3C CSS Selectors Level 3 specificity calculator `(0, a, b, c)` and comparator.
/// Single-pass O(N) lexical scanner — replaces OG's 14 sequential regex rewrite passes!

fn is_delim(c: int): bool {
  return c == 32 || c == 9 || c == 10 || c == 13 || c == 43 || c == 62 || c == 126 || c == 46 || c == 91 || c == 58 || c == 35 || c == 41 || c == 40 || c == 42
}

fn is_legacy_pseudo_el(name: str): bool {
  lo = name.lower()
  return lo == "before" || lo == "after" || lo == "first-line" || lo == "first-letter"
}

fn calc_single(raw: str): record {
  brace = raw.indexOf("{")
  s = brace >= 0 ? raw.slice(0, brace) : raw
  n = s.len
  a = 0
  b = 0
  c = 0
  i = 0
  for _loop in 0..n + 1 {
    if i >= n { break }
    ch = s.charCode(i)
    // Skip whitespace, combinators, universal selector, parens
    if ch == 32 || ch == 9 || ch == 10 || ch == 13 || ch == 43 || ch == 62 || ch == 126 || ch == 42 || ch == 40 || ch == 41 {
      i += 1
      continue
    }
    // Attribute selector [...] -> b++
    if ch == 91 {
      end = s.indexOf("]", i + 1)
      if end > i + 1 {
        b += 1
        i = end + 1
      } else {
        i += 1
      }
      continue
    }
    // ID selector #ident -> a++
    if ch == 35 {
      i += 1
      start = i
      for _id in 0..n {
        if i >= n { break }
        x = s.charCode(i)
        if x == 92 && i + 1 < n {
          i += 2
          continue
        }
        if is_delim(x) { break }
        i += 1
      }
      if i > start { a += 1 }
      continue
    }
    // Class selector .ident -> b++
    if ch == 46 {
      i += 1
      start = i
      for _cl in 0..n {
        if i >= n { break }
        x = s.charCode(i)
        if x == 92 && i + 1 < n {
          i += 2
          continue
        }
        if is_delim(x) { break }
        i += 1
      }
      if i > start { b += 1 }
      continue
    }
    // Pseudo-element ::name -> c++, or pseudo-class :name / :not(...) / :before
    if ch == 58 {
      is_dbl = i + 1 < n && s.charCode(i + 1) == 58
      i += is_dbl ? 2 : 1
      start = i
      for _ps in 0..n {
        if i >= n || is_delim(s.charCode(i)) { break }
        i += 1
      }
      name = s.slice(start, i)
      if name.len == 0 { continue }
      lo = name.lower()
      if is_dbl || is_legacy_pseudo_el(lo) {
        c += 1
      } else if lo == "not" || lo == "local" || lo == "global" {
        // :not(...), :local(...), :global(...) don't add specificity themselves;
        // inner selectors inside (...) are scored on subsequent iterations!
        continue
      } else {
        b += 1
        // Skip functional pseudo-class arguments e.g. :nth-child(2n+1), :lang(en)
        if i < n && s.charCode(i) == 40 {
          close = s.indexOf(")", i + 1)
          if close >= 0 { i = close + 1 }
        }
      }
      continue
    }
    // Element type selector -> c++
    start = i
    for _el in 0..n {
      if i >= n { break }
      x = s.charCode(i)
      if x == 92 && i + 1 < n {
        i += 2
        continue
      }
      if is_delim(x) { break }
      i += 1
    }
    if i > start { c += 1 }
  }
  return {
    selector: raw,
    specificity: "0," + str(a) + "," + str(b) + "," + str(c),
    specificityArray: [0, a, b, c]
  }
}

fn calc_all(input: str): list {
  parts = input.split(",")
  out = []
  for p in parts {
    if p.len > 0 {
      out = out + [calc_single(p)]
    }
  }
  return out
}

fn compare_sel(sel_a: str, sel_b: str): int {
  sa = calc_single(sel_a).specificityArray
  sb = calc_single(sel_b).specificityArray
  for i in 0..4 {
    if sa[i] < sb[i] { return -1 }
    if sa[i] > sb[i] { return 1 }
  }
  return 0
}

view calculate(input: str): list = calc_all(input)
view compare(sel_a: str, sel_b: str): int = compare_sel(sel_a, sel_b)

state ready {
  on score(input: str) -> done(calc_all(input))
}

final state done(results)
