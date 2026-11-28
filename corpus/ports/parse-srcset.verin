/// Port of `parse-srcset` (MIT License — albell/parse-srcset).
/// WHATWG HTML §4.8.4.2.1 `<img srcset>` responsive image candidate parser.
/// O(N) zero-regex state machine tokenizer + descriptor validator (`w`, `x`, `h`).

fn is_html_space(c: int): bool {
  return c == 32 || c == 9 || c == 10 || c == 12 || c == 13
}

fn is_valid_float(s: str): bool {
  n = s.len
  if n == 0 { return false }
  i = 0
  if s.charCode(0) == 45 { i = 1 }
  digits_before = 0
  for _a in 0..n {
    if i >= n { break }
    c = s.charCode(i)
    if c >= 48 && c <= 57 {
      digits_before += 1
      i += 1
    } else {
      break
    }
  }
  digits_after = 0
  if i < n && s.charCode(i) == 46 {
    i += 1
    for _b in 0..n {
      if i >= n { break }
      c = s.charCode(i)
      if c >= 48 && c <= 57 {
        digits_after += 1
        i += 1
      } else {
        break
      }
    }
    if digits_after == 0 { return false }
  }
  if digits_before == 0 && digits_after == 0 { return false }
  if i < n && (s.charCode(i) == 101 || s.charCode(i) == 69) {
    i += 1
    if i < n && (s.charCode(i) == 43 || s.charCode(i) == 45) { i += 1 }
    ed = 0
    for _e in 0..n {
      if i >= n { break }
      c = s.charCode(i)
      if c >= 48 && c <= 57 {
        ed += 1
        i += 1
      } else {
        break
      }
    }
    if ed == 0 { return false }
  }
  return i == n
}

fn parse_desc_list(url: str, descs: list): any {
  err = false
  has_w = false
  has_d = false
  has_h = false
  w = 0
  d = 0.0
  h = 0
  for desc in descs {
    dl = desc.len
    if dl < 2 {
      err = true
      continue
    }
    last = desc.charCode(dl - 1)
    val = desc.slice(0, dl - 1)
    if last == 119 && val.isInt() {
      iv = int(val)
      if has_w || has_d || iv <= 0 { err = true } else {
        has_w = true
        w = iv
      }
    } else if last == 120 && is_valid_float(val) {
      fv = float(val)
      if has_w || has_d || has_h || fv < 0.0 { err = true } else {
        has_d = true
        d = fv
      }
    } else if last == 104 && val.isInt() {
      iv = int(val)
      if has_h || has_d || iv <= 0 { err = true } else {
        has_h = true
        h = iv
      }
    } else {
      err = true
    }
  }
  if err || (has_h && !has_w) { return null }
  cand = { url: url }
  if has_w { cand = cand.set("w", w) }
  if has_d { cand = cand.set("d", d) }
  if has_h { cand = cand.set("h", h) }
  return cand
}

fn parse_srcset(input: str): list {
  n = input.len
  pos = 0
  out = []
  for _outer in 0..n + 1 {
    // Skip leading commas and spaces
    for _sk in 0..n {
      if pos >= n { break }
      c = input.charCode(pos)
      if !is_html_space(c) && c != 44 { break }
      pos += 1
    }
    if pos >= n { break }
    // Collect non-space URL
    u_start = pos
    for _u in 0..n {
      if pos >= n || is_html_space(input.charCode(pos)) { break }
      pos += 1
    }
    url = input.slice(u_start, pos)
    descs = []
    if url.ends(",") {
      ue = url.len
      for _tc in 0..url.len {
        if ue <= 0 || url.charCode(ue - 1) != 44 { break }
        ue -= 1
      }
      url = url.slice(0, ue)
    } else {
      // Descriptor tokenizer (0=in_desc, 1=in_parens, 2=after_desc)
      for _ws in 0..n {
        if pos >= n || !is_html_space(input.charCode(pos)) { break }
        pos += 1
      }
      mode = 0
      d_start = pos
      has_cur = false
      for _tok in 0..n + 1 {
        if pos >= n {
          if has_cur && pos > d_start { descs = descs + [input.slice(d_start, pos)] }
          break
        }
        c = input.charCode(pos)
        if mode == 0 {
          if is_html_space(c) {
            if has_cur && pos > d_start {
              descs = descs + [input.slice(d_start, pos)]
              has_cur = false
              mode = 2
            }
          } else if c == 44 {
            if has_cur && pos > d_start { descs = descs + [input.slice(d_start, pos)] }
            pos += 1
            break
          } else if c == 40 {
            if !has_cur {
              d_start = pos
              has_cur = true
            }
            mode = 1
          } else {
            if !has_cur {
              d_start = pos
              has_cur = true
            }
          }
        } else if mode == 1 {
          if c == 41 { mode = 0 }
        } else {
          if !is_html_space(c) {
            mode = 0
            continue
          }
        }
        pos += 1
      }
    }
    cand = parse_desc_list(url, descs)
    if cand != null { out = out + [cand] }
  }
  return out
}

view parse(input: str): list = parse_srcset(input)

state ready {
  on decode(input: str) -> done(parse_srcset(input))
}

final state done(candidates)
