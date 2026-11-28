/// Port of Dijkstra's Shunting-Yard Infix-to-RPN Compiler & Stack Evaluator (MIT License).
/// Spec: Edsger W. Dijkstra (1961) — Shunting-Yard Algorithm.
///
/// Pure compiler + stack VM:
/// - `to_rpn(expr)`: compiles infix arithmetic expressions (`3 + 4 * 2 / (1 - 5) ^ 2`) with
///   precedence, left/right associativity, and balanced-parenthesis validation into RPN tokens.
/// - `eval_infix(expr)`: compiles to RPN and evaluates cleanly via stack machine (rejects div-by-zero!).

fn op_prec(op: str): int {
  return match op {
    "+" | "-" => 2,
    "*" | "/" | "%" => 3,
    "^" => 4,
    _ => 0,
  }
}

fn is_right_assoc(op: str): bool {
  return op == "^"
}

fn tokenize_arith(expr: str): list {
  n = expr.len
  out = []
  i = 0
  for _k in 0..n {
    if i >= n { break }
    c = expr.slice(i, i + 1)
    if c == " " || c == "\t" { i += 1; continue }
    if (c >= "0" && c <= "9") || c == "." {
      start = i
      for _d in 0..n {
        if i >= n { break }
        ch = expr.slice(i, i + 1)
        if (ch >= "0" && ch <= "9") || ch == "." { i += 1 } else { break }
      }
      out = [...out, expr.slice(start, i)]
      continue
    }
    out = [...out, c]
    i += 1
  }
  return out
}

fn compile_rpn(expr: str): record {
  toks = tokenize_arith(expr)
  out = []
  ops = []
  for tok in toks {
    c0 = tok.slice(0, 1)
    if (c0 >= "0" && c0 <= "9") || c0 == "." {
      out = [...out, tok]
      continue
    }
    if tok == "(" {
      ops = [...ops, "("]
      continue
    }
    if tok == ")" {
      found = false
      for _p in 0..ops.len {
        if ops.len == 0 { break }
        top = str(ops[ops.len - 1])
        ops = ops.slice(0, ops.len - 1)
        if top == "(" { found = true; break }
        out = [...out, top]
      }
      if !found { return { ok: false, rpn: [], error: "mismatched ')'" } }
      continue
    }
    p1 = op_prec(tok)
    if p1 == 0 { return { ok: false, rpn: [], error: "unknown token" } }
    for _p in 0..ops.len {
      if ops.len == 0 { break }
      top = str(ops[ops.len - 1])
      if top == "(" { break }
      p2 = op_prec(top)
      if p2 > p1 || (p2 == p1 && !is_right_assoc(tok)) {
        out = [...out, top]
        ops = ops.slice(0, ops.len - 1)
      } else {
        break
      }
    }
    ops = [...ops, tok]
  }
  for _r in 0..ops.len {
    if ops.len == 0 { break }
    top = str(ops[ops.len - 1])
    ops = ops.slice(0, ops.len - 1)
    if top == "(" { return { ok: false, rpn: [], error: "mismatched '('" } }
    out = [...out, top]
  }
  return { ok: true, rpn: out, error: "" }
}

fn pow_int(base: float, exp_f: float): float {
  e = int(exp_f)
  if e == 0 { return 1.0 }
  neg = e < 0
  n = neg ? 0 - e : e
  acc = 1.0
  b = base
  for _k in 0..32 {
    if n <= 0 { break }
    if n % 2 == 1 { acc = acc * b }
    b = b * b
    n = int(math.floor(n / 2))
  }
  return neg ? 1.0 / acc : acc
}

fn eval_rpn(rpn: list): record {
  stk = []
  for tok in rpn {
    s = str(tok)
    p = op_prec(s)
    if p == 0 {
      stk = [...stk, float(s)]
      continue
    }
    if stk.len < 2 { return { ok: false, value: 0.0, error: "stack underflow" } }
    b = float(stk[stk.len - 1])
    a = float(stk[stk.len - 2])
    stk = stk.slice(0, stk.len - 2)
    if s == "/" && b == 0.0 { return { ok: false, value: 0.0, error: "division by zero" } }
    v = match s {
      "+" => a + b,
      "-" => a - b,
      "*" => a * b,
      "/" => a / b,
      "%" => a % b,
      "^" => pow_int(a, b),
      _ => 0.0,
    }
    stk = [...stk, v]
  }
  if stk.len != 1 { return { ok: false, value: 0.0, error: "malformed expression" } }
  return { ok: true, value: float(stk[0]), error: "" }
}

fn eval_expr(expr: str): record {
  c = compile_rpn(expr)
  if !c.ok { return { ok: false, value: 0.0, error: c.error } }
  return eval_rpn(c.rpn)
}

view to_rpn(expr: str): record = compile_rpn(expr)
view eval_infix(expr: str): record = eval_expr(expr)

state ready {
  on evaluate(expr: str) -> done(eval_expr(expr))
}

final state done(result)
