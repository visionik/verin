/// Zero-Regex SQL Lexical Tokenizer (MIT License — ANSI SQL-92/2011 Lexer).
/// Classifies SQL queries into `{ kind, value }` tokens: keywords, identifiers, quoted strings
/// (with `''` escape handling), numbers, multi-char operators (`!=`, `<>`, `<=`, `>=`, `||`),
/// punctuation, while stripping `--` line comments and `/* */` block comments in a single O(N) pass.

fn is_alpha(c: int): bool {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95
}

fn is_digit(c: int): bool {
  return c >= 48 && c <= 57
}

fn is_keyword(up: str): bool {
  return match up {
    "SELECT" => true,
    "FROM" => true,
    "WHERE" => true,
    "AND" => true,
    "OR" => true,
    "NOT" => true,
    "IN" => true,
    "IS" => true,
    "NULL" => true,
    "AS" => true,
    "JOIN" => true,
    "LEFT" => true,
    "INNER" => true,
    "ON" => true,
    "GROUP" => true,
    "BY" => true,
    "ORDER" => true,
    "ASC" => true,
    "DESC" => true,
    "LIMIT" => true,
    "OFFSET" => true,
    "INSERT" => true,
    "INTO" => true,
    "VALUES" => true,
    "UPDATE" => true,
    "SET" => true,
    "DELETE" => true,
    "CREATE" => true,
    "TABLE" => true,
    "DISTINCT" => true,
    _ => false,
  }
}

fn tokenize_sql(sql: str): list {
  n = sql.len
  out = []
  i = 0
  for _loop in 0..n + 1 {
    if i >= n { break }
    c = sql.charCode(i)
    // Skip whitespace
    if c == 32 || c == 9 || c == 10 || c == 13 {
      i += 1
      continue
    }
    // Line comment -- ...
    if c == 45 && i + 1 < n && sql.charCode(i + 1) == 45 {
      nl = sql.indexOf("\n", i + 2)
      i = nl >= 0 ? nl + 1 : n
      continue
    }
    // Block comment /* ... */
    if c == 47 && i + 1 < n && sql.charCode(i + 1) == 42 {
      end = sql.indexOf("*/", i + 2)
      i = end >= 0 ? end + 2 : n
      continue
    }
    // Single-quoted string '...' with '' escape
    if c == 39 {
      i += 1
      val = ""
      seg = i
      for _s in 0..n {
        if i >= n { break }
        if sql.charCode(i) == 39 {
          if i + 1 < n && sql.charCode(i + 1) == 39 {
            val = val + sql.slice(seg, i + 1)
            i += 2
            seg = i
            continue
          }
          val = val + sql.slice(seg, i)
          i += 1
          break
        }
        i += 1
      }
      out = [...out, { kind: "string", value: val }]
      continue
    }
    // Number literal
    if is_digit(c) {
      start = i
      for _d in 0..n {
        if i >= n { break }
        x = sql.charCode(i)
        if !is_digit(x) && x != 46 { break }
        i += 1
      }
      out = [...out, { kind: "number", value: sql.slice(start, i) }]
      continue
    }
    // Identifier or Keyword
    if is_alpha(c) {
      start = i
      for _id in 0..n {
        if i >= n { break }
        x = sql.charCode(i)
        if !is_alpha(x) && !is_digit(x) { break }
        i += 1
      }
      raw = sql.slice(start, i)
      up = raw.upper()
      out = [...out, { kind: is_keyword(up) ? "keyword" : "ident", value: is_keyword(up) ? up : raw }]
      continue
    }
    // Multi-char operators: !=, <>, <=, >=, ||
    if i + 1 < n {
      c2 = sql.charCode(i + 1)
      if (c == 33 && c2 == 61) || (c == 60 && (c2 == 61 || c2 == 62)) || (c == 62 && c2 == 61) || (c == 124 && c2 == 124) {
        out = [...out, { kind: "op", value: sql.slice(i, i + 2) }]
        i += 2
        continue
      }
    }
    // Punctuation or single-char operator
    ch = sql.slice(i, i + 1)
    k = (c == 40 || c == 41 || c == 44 || c == 59 || c == 46) ? "punct" : "op"
    out = [...out, { kind: k, value: ch }]
    i += 1
  }
  return out
}

view tokenize(sql: str): list = tokenize_sql(sql)

state ready {
  on lex(sql: str) -> done(tokenize_sql(sql))
}

final state done(tokens)
