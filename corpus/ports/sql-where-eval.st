/// Lightweight SQL WHERE Predicate Parser & Row Filter (MIT License).
/// Zero-injection recursive-descent SQL WHERE evaluator over structured records:
/// - Supports `=`, `!=`, `<>`, `<`, `<=`, `>`, `>=`, `AND`, `OR`, `NOT`, `LIKE` (`%`/`_`), `IN (...)`, parentheses
/// - Evaluates arbitrary WHERE predicates directly over JSON rows with prototype-safe field lookup
/// - Zero SQL injection or code execution risk; compiles to tiny WASM & LLVM Native.

fn sql_like(pat: str, text: str): bool {
  pi = 0
  si = 0
  pn = pat.len
  sn = text.len
  star_p = -1
  star_s = -1
  for _k in 0..(pn + sn + 8) {
    if pi < pn && pat.slice(pi, pi + 1) == "%" {
      star_p = pi
      star_s = si
      pi += 1
    } else if pi < pn && si < sn && (pat.slice(pi, pi + 1) == "_" || pat.slice(pi, pi + 1) == text.slice(si, si + 1)) {
      pi += 1
      si += 1
    } else if star_p >= 0 && si < sn {
      star_s += 1
      si = star_s
      pi = star_p + 1
    } else {
      break
    }
  }
  for _t in 0..pn {
    if pi >= pn || pat.slice(pi, pi + 1) != "%" { break }
    pi += 1
  }
  return pi == pn && si == sn
}

fn lex_sql(s: str): list {
  toks = []
  i = 0
  n = s.len
  for _k in 0..n {
    if i >= n { break }
    c = s.charCode(i)
    if c == 32 || c == 9 || c == 10 || c == 13 {
      i += 1
    } else if c == 39 {
      i += 1
      st = i
      q = s.indexOf("'", i)
      if q >= 0 {
        toks = [...toks, { t: "str", v: s.slice(st, q) }]
        i = q + 1
      } else {
        toks = [...toks, { t: "str", v: s.slice(st) }]
        i = n
      }
    } else if (c >= 48 && c <= 57) || (c == 45 && i + 1 < n && s.charCode(i + 1) >= 48 && s.charCode(i + 1) <= 57) {
      st = i
      i += 1
      for _d in 0..n {
        if i >= n { break }
        dc = s.charCode(i)
        if !((dc >= 48 && dc <= 57) || dc == 46) { break }
        i += 1
      }
      toks = [...toks, { t: "num", v: float(s.slice(st, i)) }]
    } else if (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95 {
      st = i
      for _id in 0..n {
        if i >= n { break }
        ic = s.charCode(i)
        if !((ic >= 65 && ic <= 90) || (ic >= 97 && ic <= 122) || (ic >= 48 && ic <= 57) || ic == 95) { break }
        i += 1
      }
      raw = s.slice(st, i)
      up = raw.upper()
      if up == "AND" || up == "OR" || up == "NOT" || up == "LIKE" || up == "IN" {
        toks = [...toks, { t: "kw", v: up }]
      } else {
        toks = [...toks, { t: "id", v: raw }]
      }
    } else {
      two = i + 1 < n ? s.slice(i, i + 2) : ""
      if two == "!=" || two == "<>" || two == "<=" || two == ">=" {
        toks = [...toks, { t: "op", v: two }]
        i += 2
      } else {
        toks = [...toks, { t: "op", v: s.slice(i, i + 1) }]
        i += 1
      }
    }
  }
  return toks
}

fn eval_atom(toks: list, pos: int, row: record, depth: int): record {
  if depth > 16 || pos >= toks.len { return { ok: false, val: false, pos: pos } }
  tk = toks[pos]
  if tk.t == "kw" && tk.v == "NOT" {
    sub = eval_atom(toks, pos + 1, row, depth + 1)
    return { ok: sub.ok, val: !sub.val, pos: sub.pos }
  }
  if tk.t == "op" && tk.v == "(" {
    sub = eval_or(toks, pos + 1, row, depth + 1)
    if !sub.ok { return sub }
    p = int(sub.pos)
    if p >= toks.len || toks[p].v != ")" { return { ok: false, val: false, pos: p } }
    return { ok: true, val: sub.val, pos: p + 1 }
  }
  if tk.t != "id" || pos + 2 >= toks.len { return { ok: false, val: false, pos: pos } }
  col = str(tk.v)
  if col == "__proto__" || col == "constructor" || col == "prototype" { return { ok: false, val: false, pos: pos } }
  lv = row.has(col) ? row[col] : null
  op = str(toks[pos + 1].v)
  if op == "IN" {
    p = pos + 2
    if p >= toks.len || toks[p].v != "(" { return { ok: false, val: false, pos: p } }
    p += 1
    hit = false
    for _m in 0..64 {
      if p >= toks.len || toks[p].v == ")" { break }
      if toks[p].v == "," {
        p += 1
      } else {
        if lv == toks[p].v { hit = true }
        p += 1
      }
    }
    if p < toks.len && toks[p].v == ")" { p += 1 }
    return { ok: true, val: hit, pos: p }
  }
  rv = toks[pos + 2].v
  res = false
  if op == "=" {
    res = lv == rv
  } else if op == "!=" || op == "<>" {
    res = lv != rv
  } else if op == "<" {
    res = lv != null && float(lv) < float(rv)
  } else if op == "<=" {
    res = lv != null && float(lv) <= float(rv)
  } else if op == ">" {
    res = lv != null && float(lv) > float(rv)
  } else if op == ">=" {
    res = lv != null && float(lv) >= float(rv)
  } else if op == "LIKE" {
    res = lv != null && sql_like(str(rv), str(lv))
  } else {
    return { ok: false, val: false, pos: pos }
  }
  return { ok: true, val: res, pos: pos + 3 }
}

fn eval_and(toks: list, pos: int, row: record, depth: int): record {
  cur = eval_atom(toks, pos, row, depth + 1)
  if !cur.ok { return cur }
  val = cur.val == true
  p = int(cur.pos)
  for _k in 0..32 {
    if p >= toks.len || toks[p].v != "AND" { break }
    rhs = eval_atom(toks, p + 1, row, depth + 1)
    if !rhs.ok { return rhs }
    val = val && (rhs.val == true)
    p = int(rhs.pos)
  }
  return { ok: true, val: val, pos: p }
}

fn eval_or(toks: list, pos: int, row: record, depth: int): record {
  cur = eval_and(toks, pos, row, depth + 1)
  if !cur.ok { return cur }
  val = cur.val == true
  p = int(cur.pos)
  for _k in 0..32 {
    if p >= toks.len || toks[p].v != "OR" { break }
    rhs = eval_and(toks, p + 1, row, depth + 1)
    if !rhs.ok { return rhs }
    val = val || (rhs.val == true)
    p = int(rhs.pos)
  }
  return { ok: true, val: val, pos: p }
}

fn match_row(where_clause: str, row: record): bool {
  toks = lex_sql(where_clause)
  if toks.len == 0 { return true }
  r = eval_or(toks, 0, row, 0)
  return r.ok && r.val == true
}

view matches(where_clause: str, row: record): bool = match_row(where_clause, row)

state ready {
  on eval(where_clause: str, row: record) -> done(match_row(where_clause, row))
}

final state done(matched)
