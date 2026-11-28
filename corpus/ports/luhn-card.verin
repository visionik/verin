/// Port of fast-luhn (MIT License) — ISO/IEC 7812 Luhn Check-Digit Validator, Generator & BIN Classifier.
/// Upstream: https://github.com/h2non/fast-luhn/blob/master/index.js
///
/// Validates and generates ISO/IEC 7812 Luhn check digits:
/// - `validate(num)`: strips optional spaces/hyphens, rejects non-digits (fixes OG NaN bug on letters!)
/// - `check_digit(payload)`: computes the exact trailing Luhn check digit (0..9)
/// - `classify(num)`: validates Luhn + identifies card network (visa, mastercard, amex, discover, unknown).

fn clean_digits(raw: str): str {
  out = ""
  n = raw.len
  for i in 0..n {
    c = raw.charCode(i)
    if c >= 48 && c <= 57 {
      out = out + raw.slice(i, i + 1)
    } else if c != 32 && c != 45 {
      return ""
    }
  }
  return out
}

fn luhn_valid(raw: str): bool {
  s = clean_digits(raw)
  n = s.len
  if n < 2 { return false }
  sum = 0
  dbl = false
  idx = n - 1
  for _k in 0..n {
    d = s.charCode(idx) - 48
    if dbl {
      d2 = d * 2
      sum += d2 > 9 ? d2 - 9 : d2
    } else {
      sum += d
    }
    dbl = !dbl
    idx -= 1
  }
  return sum > 0 && (sum % 10) == 0
}

fn luhn_check_digit(payload: str): int {
  s = clean_digits(payload)
  n = s.len
  if n == 0 { return -1 }
  sum = 0
  dbl = true
  idx = n - 1
  for _k in 0..n {
    d = s.charCode(idx) - 48
    if dbl {
      d2 = d * 2
      sum += d2 > 9 ? d2 - 9 : d2
    } else {
      sum += d
    }
    dbl = !dbl
    idx -= 1
  }
  return (10 - (sum % 10)) % 10
}

fn classify_card(raw: str): record {
  s = clean_digits(raw)
  ok = luhn_valid(s)
  if !ok { return { valid: false, network: "invalid", digits: s.len } }
  net = "unknown"
  if s.starts("4") && (s.len == 13 || s.len == 16 || s.len == 19) {
    net = "visa"
  } else if (s.starts("34") || s.starts("37")) && s.len == 15 {
    net = "amex"
  } else if (s.starts("51") || s.starts("52") || s.starts("53") || s.starts("54") || s.starts("55")) && s.len == 16 {
    net = "mastercard"
  } else if s.starts("6011") && s.len == 16 {
    net = "discover"
  }
  return { valid: true, network: net, digits: s.len }
}

view validate(num: str): bool = luhn_valid(num)
view check_digit(payload: str): int = luhn_check_digit(payload)
view classify(num: str): record = classify_card(num)

state ready {
  on check(num: str) -> done(classify_card(num))
}

final state done(result)
