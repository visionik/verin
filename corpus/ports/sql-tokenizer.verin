/// Zero-Regex SQL Lexical Tokenizer (MIT License — ANSI SQL-92/2011 Lexer).
/// Idiomatic StateScript v0.5: `enum TokKind: u8`, packed `struct Token`, `Token[](cap: 32)`,
/// `Cursor(sql)`, ASCII byte literals `b'\''` / `b'-'`, `str.builder()`, and zero-copy slices!

enum TokKind: u8 {
  Keyword,
  Ident,
  Number,
  Str,
  Op,
  Punct
}

struct Token {
  kind: str,
  value: str
}

fn kind_name(k: TokKind): str {
  return match k {
    TokKind.Keyword => "keyword",
    TokKind.Ident => "ident",
    TokKind.Number => "number",
    TokKind.Str => "string",
    TokKind.Op => "op",
    TokKind.Punct => "punct"
  }
}

fn is_alpha(c: i32): bool {
  return (c >= b'A' && c <= b'Z') || (c >= b'a' && c <= b'z') || c == b'_'
}

fn is_digit(c: i32): bool {
  return c >= b'0' && c <= b'9'
}

fn is_keyword(up: str): bool {
  return match up {
    "SELECT" | "FROM" | "WHERE" | "AND" | "OR" | "NOT" | "IN" | "IS" | "NULL" | "AS" => true,
    "JOIN" | "LEFT" | "INNER" | "ON" | "GROUP" | "BY" | "ORDER" | "ASC" | "DESC" => true,
    "LIMIT" | "OFFSET" | "INSERT" | "INTO" | "VALUES" | "UPDATE" | "SET" | "DELETE" => true,
    "CREATE" | "TABLE" | "DISTINCT" => true,
    _ => false,
  }
}

fn tokenize_sql(sql: str): Token[] {
  n = sql.len
  out = Token[](cap: 32)
  cur = Cursor(sql)
  repeat until cur.eof() limit 1_000_000 {
    cur.skip.ws()
    if cur.eof() { break }
    i = cur.pos
    c = cur.peek.byte()
    // Line comment -- ...
    if c == b'-' && cur.eat("--") {
      cur.skip.until(b'\n')
      if !cur.eof() { cur.next.byte() }
      continue
    }
    // Block comment /* ... */
    if c == b'/' && cur.eat("/*") {
      end = sql.find("*/", cur.pos)
      target = end >= 0 ? end + 2 : n
      repeat until cur.pos >= target limit 1_000_000 { cur.next.byte() }
      continue
    }
    // Single-quoted string '...' with '' escape
    if c == b'\'' {
      cur.next.byte()
      sb = str.builder(cap: 32)
      repeat until cur.eof() limit 1_000_000 {
        ch = cur.next.byte()
        if ch == b'\'' {
          if cur.peek.byte() == b'\'' {
            cur.next.byte()
            sb.push.byte(b'\'')
            continue
          }
          break
        }
        sb.push.byte(ch)
      }
      out.push(Token { kind: kind_name(TokKind.Str), value: sb.str() })
      continue
    }
    // Number literal
    if is_digit(c) {
      start = cur.pos
      repeat until cur.eof() limit 1_000_000 {
        x = cur.peek.byte()
        if !is_digit(x) && x != b'.' { break }
        cur.next.byte()
      }
      out.push(Token { kind: kind_name(TokKind.Number), value: sql[start..cur.pos] })
      continue
    }
    // Identifier or Keyword
    if is_alpha(c) {
      start = cur.pos
      repeat until cur.eof() limit 1_000_000 {
        x = cur.peek.byte()
        if !is_alpha(x) && !is_digit(x) { break }
        cur.next.byte()
      }
      raw = sql[start..cur.pos]
      up = raw.upper()
      if is_keyword(up) {
        out.push(Token { kind: kind_name(TokKind.Keyword), value: up })
      } else {
        out.push(Token { kind: kind_name(TokKind.Ident), value: raw })
      }
      continue
    }
    // Multi-char operators: !=, <>, <=, >=, ||
    if (c == b'!' || c == b'<' || c == b'>' || c == b'|') && (cur.eat("!=") || cur.eat("<>") || cur.eat("<=") || cur.eat(">=") || cur.eat("||")) {
      out.push(Token { kind: kind_name(TokKind.Op), value: sql[i..cur.pos] })
      continue
    }
    // Punctuation or single-char operator
    cur.next.byte()
    k = (c == b'(' || c == b')' || c == b',' || c == b';' || c == b'.') ? TokKind.Punct : TokKind.Op
    out.push(Token { kind: kind_name(k), value: sql[i..cur.pos] })
  }
  return out
}

view tokenize(sql: str): Token[] = tokenize_sql(sql)

state ready {
  on lex(sql: str) -> done(tokenize_sql(sql))
}

final state done(tokens)
