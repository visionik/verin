/// Strict Canonical Subtractive Roman Numeral Codec (MIT License).
///
/// Bidirectional canonical Roman numeral converter (`1..3999`):
/// - `to_roman(n)`: converts `1 <= n <= 3999` to canonical subtractive Roman string
/// - `from_roman(s)`: parses Roman numeral AND verifies canonical round-trip (rejecting invalid `IIII` or `IC`!).

fn to_roman_str(num: int): str {
  if num < 1 || num > 3999 { return "" }
  vals = [1000, 900, 500, 400, 100, 90, 50, 40, 10, 9, 5, 4, 1]
  syms = ["M", "CM", "D", "CD", "C", "XC", "L", "XL", "X", "IX", "V", "IV", "I"]
  n = num
  out = ""
  for i in 0..13 {
    v = int(vals[i])
    sym = str(syms[i])
    for _k in 0..4 {
      if n < v { break }
      out = out + sym
      n -= v
    }
  }
  return out
}

fn roman_digit(c: int): int {
  return match c {
    73 => 1
    86 => 5
    88 => 10
    76 => 50
    67 => 100
    68 => 500
    77 => 1000
    _  => 0
  }
}

fn from_roman_val(raw: str): record {
  s = raw.trim().upper()
  n = s.len
  if n == 0 || n > 15 { return { ok: false, value: 0 } }
  total = 0
  prev = 0
  idx = n - 1
  for _k in 0..n {
    v = roman_digit(s.charCode(idx))
    if v == 0 { return { ok: false, value: 0 } }
    if v < prev {
      total -= v
    } else {
      total += v
      prev = v
    }
    idx -= 1
  }
  if total < 1 || total > 3999 || to_roman_str(total) != s {
    return { ok: false, value: 0 }
  }
  return { ok: true, value: total }
}

view to_roman(n: int): str = to_roman_str(n)
view from_roman(s: str): record = from_roman_val(s)

state ready {
  on convert(n: int) -> done(to_roman_str(n))
}

final state done(roman)
