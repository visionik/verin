/// American Soundex Phonetic Indexer (MIT License — Knuth TAOCP Vol. 3 / NARA standard).
/// Compiles letter-to-digit table to Wave 7 O(1) LLVM `switch i32` jump table.
/// Handles H/W consonant-coalescing (`Ashcraft` == `Ashcroft` == `A261`, `Robert` == `Rupert` == `R163`).

fn soundex_digit(ch: str): str {
  return match ch {
    "B" => "1", "F" => "1", "P" => "1", "V" => "1",
    "C" => "2", "G" => "2", "J" => "2", "K" => "2", "Q" => "2", "S" => "2", "X" => "2", "Z" => "2",
    "D" => "3", "T" => "3",
    "L" => "4",
    "M" => "5", "N" => "5",
    "R" => "6",
    _ => "",
  }
}

fn soundex(raw: str): str {
  up = raw.trim().upper()
  if up == "" { return "" }
  // Find first ASCII letter
  first_idx = -1
  for i in 0..up.len {
    c = up.charCode(i)
    if c >= 65 && c <= 90 {
      first_idx = i
      break
    }
  }
  if first_idx < 0 { return "" }
  first = up.slice(first_idx, first_idx + 1)
  out = first
  prev = soundex_digit(first)
  for i in first_idx + 1..up.len {
    if out.len >= 4 { break }
    ch = up.slice(i, i + 1)
    if ch == "H" || ch == "W" { continue }
    d = soundex_digit(ch)
    if d == "" {
      prev = ""
    } else if d != prev {
      out = out + d
      prev = d
    }
  }
  for _p in 0..4 {
    if out.len >= 4 { break }
    out = out + "0"
  }
  return out
}

view encode(word: str): str = soundex(word)

state ready {
  on encode(word: str) -> done(soundex(word))
}

final state done(code)
