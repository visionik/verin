/// Port of silentmatt/expr-eval (MIT License) — Safe Recursive-Descent Math Expression Evaluator.
/// Upstream: https://github.com/silentmatt/expr-eval/blob/master/src/parser.js
///
/// Zero-eval(), zero-RegExp safe arithmetic expression tokenizer & recursive-descent evaluator:
/// - Supports `+`, `-`, `*`, `/`, `%`, `^` (right-associative power), unary `-`, parentheses `( ... )`
/// - Supports floating-point numbers and variable bindings (`vars` record)
/// - Blocks prototype property access (`__proto__`/`constructor`) and guards against division by zero.

fn is_digit(c: int): bool { return c >= 48 && c <= 57 }
fn is_ident_start(c: int): bool { return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95 }
fn is_ident_char(c: int): bool { return is_ident_start(c) || is_digit(c) }

fn tokenize(s: str): list {
  toks = []
  i = 0
  n = s.len
  for _k in 0..n {
    if i >= n { break }
    c = s.charCode(i)
    if c == 32 || c == 9 || c == 10 || c == 13 {
      i += 1
    } else if is_digit(c) || c == 46 {
      st = i
      for _d in 0..n {
        if i >= n { break }
        dc = s.charCode(i)
        if !is_digit(dc) && dc != 46 { break }
        i += 1
      }
      toks = [...toks, { t: "num", v: float(s.slice(st, i)) }]
    } else if is_ident_start(c) {
      st = i
      for _id in 0..n {
        if i >= n { break }
        if !is_ident_char(s.charCode(i)) { break }
        i += 1
      }
      toks = [...toks, { t: "id", v: s.slice(st, i) }]
    } else {
      toks = [...toks, { t: "op", v: s.slice(i, i + 1) }]
      i += 1
    }
  }
  return toks
}

fn parse_primary(toks: list, pos: int, vars: record, depth: int): record {
  if depth > 24 || pos >= toks.len { return { ok: false, val: 0.0, pos: pos } }
  tk = toks[pos]
  if tk.t == "op" && tk.v == "-" {
    sub = parse_primary(toks, pos + 1, vars, depth + 1)
    if !sub.ok { return sub }
    return { ok: true, val: -float(sub.val), pos: sub.pos }
  }
  if tk.t == "op" && tk.v == "+" {
    return parse_primary(toks, pos + 1, vars, depth + 1)
  }
  if tk.t == "op" && tk.v == "(" {
    sub = parse_add(toks, pos + 1, vars, depth + 1)
    if !sub.ok { return sub }
    p = int(sub.pos)
    if p >= toks.len || toks[p].v != ")" { return { ok: false, val: 0.0, pos: p } }
    return { ok: true, val: sub.val, pos: p + 1 }
  }
  if tk.t == "num" {
    return { ok: true, val: float(tk.v), pos: pos + 1 }
  }
  if tk.t == "id" {
    nm = str(tk.v)
    if nm == "__proto__" || nm == "constructor" || nm == "prototype" || !vars.has(nm) {
      return { ok: false, val: 0.0, pos: pos + 1 }
    }
    return { ok: true, val: float(vars[nm]), pos: pos + 1 }
  }
  return { ok: false, val: 0.0, pos: pos }
}

fn parse_pow(toks: list, pos: int, vars: record, depth: int): record {
  left = parse_primary(toks, pos, vars, depth + 1)
  if !left.ok { return left }
  p = int(left.pos)
  if p < toks.len && toks[p].t == "op" && toks[p].v == "^" {
    right = parse_pow(toks, p + 1, vars, depth + 1)
    if !right.ok { return right }
    return { ok: true, val: math.pow(float(left.val), float(right.val)), pos: right.pos }
  }
  return left
}

fn parse_mul(toks: list, pos: int, vars: record, depth: int): record {
  cur = parse_pow(toks, pos, vars, depth + 1)
  if !cur.ok { return cur }
  val = float(cur.val)
  p = int(cur.pos)
  for _k in 0..64 {
    if p >= toks.len || toks[p].t != "op" { break }
    op = str(toks[p].v)
    if op != "*" && op != "/" && op != "%" { break }
    rhs = parse_pow(toks, p + 1, vars, depth + 1)
    if !rhs.ok { return rhs }
    rv = float(rhs.val)
    if (op == "/" || op == "%") && rv == 0.0 { return { ok: false, val: 0.0, pos: rhs.pos } }
    val = op == "*" ? val * rv : (op == "/" ? val / rv : val % rv)
    p = int(rhs.pos)
  }
  return { ok: true, val: val, pos: p }
}

fn parse_add(toks: list, pos: int, vars: record, depth: int): record {
  cur = parse_mul(toks, pos, vars, depth + 1)
  if !cur.ok { return cur }
  val = float(cur.val)
  p = int(cur.pos)
  for _k in 0..64 {
    if p >= toks.len || toks[p].t != "op" { break }
    op = str(toks[p].v)
    if op != "+" && op != "-" { break }
    rhs = parse_mul(toks, p + 1, vars, depth + 1)
    if !rhs.ok { return rhs }
    val = op == "+" ? val + float(rhs.val) : val - float(rhs.val)
    p = int(rhs.pos)
  }
  return { ok: true, val: val, pos: p }
}

fn evaluate(expr: str, vars: record): record {
  toks = tokenize(expr)
  if toks.len == 0 { return { ok: false, value: 0.0 } }
  res = parse_add(toks, 0, vars, 0)
  if !res.ok || int(res.pos) != toks.len { return { ok: false, value: 0.0 } }
  return { ok: true, value: res.val }
}

view eval(expr: str, vars: record): record = evaluate(expr, vars)

state ready {
  on compute(expr: str, vars: record) -> done(evaluate(expr, vars))
}

final state done(result)
