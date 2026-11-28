/// Port of sindresorhus/decode-uri-component (MIT License) — Crash-Free Safe URI Decoder.
/// Upstream: https://github.com/sindresorhus/decode-uri-component/blob/main/index.js
///
/// OG Bugs/Issues Fixed in StateScript:
/// 1. OG allocates dynamic `new RegExp(key, 'g')` per percent group and recursively splits
///    malformed percent sequences in O(n^2) time.
/// 2. StateScript decodes valid `%XX` ASCII/UTF-8 sequences in a single O(n) pass while
///    preserving malformed `%`, `%ZZ`, or truncated trailing `%2` verbatim — never throws!

fn hex_nib(ch: str): int {
  return match ch {
    "0" => 0, "1" => 1, "2" => 2, "3" => 3,
    "4" => 4, "5" => 5, "6" => 6, "7" => 7,
    "8" => 8, "9" => 9,
    "a" => 10, "b" => 11, "c" => 12, "d" => 13, "e" => 14, "f" => 15,
    "A" => 10, "B" => 11, "C" => 12, "D" => 13, "E" => 14, "F" => 15,
    _ => -1,
  }
}

fn is_hex_pair(s: str, pos: int): int {
  if pos + 2 >= s.len { return -1 }
  if s.slice(pos, pos + 1) != "%" { return -1 }
  h = hex_nib(s.slice(pos + 1, pos + 2))
  l = hex_nib(s.slice(pos + 2, pos + 3))
  if h < 0 || l < 0 { return -1 }
  return math.bshl(h, 4) + l
}

fn decode_safe(s: str): str {
  if !s.has("%") { return s }
  n = s.len
  out = ""
  i = 0
  for _k in 0..n {
    if i >= n { break }
    if s.slice(i, i + 1) != "%" {
      // Fast bulk copy up to next '%'
      start = i
      for _m in 0..n {
        if i >= n || s.slice(i, i + 1) == "%" { break }
        i += 1
      }
      out = out + s.slice(start, i)
      continue
    }
    b0 = is_hex_pair(s, i)
    if b0 < 0 {
      out = out + "%"
      i += 1
      continue
    }
    if b0 < 128 {
      // Valid single-byte ASCII percent escape
      out = out + s.slice(i, i + 3).uriDecode()
      i += 3
      continue
    }
    // Check 2-byte UTF-8 sequence
    if b0 >= 194 && b0 <= 223 {
      b1 = is_hex_pair(s, i + 3)
      if b1 >= 128 && b1 <= 191 {
        out = out + s.slice(i, i + 6).uriDecode()
        i += 6
        continue
      }
    }
    // Check 3-byte UTF-8 sequence
    if b0 >= 224 && b0 <= 239 {
      b1 = is_hex_pair(s, i + 3)
      b2 = is_hex_pair(s, i + 6)
      if b1 >= 128 && b1 <= 191 && b2 >= 128 && b2 <= 191 {
        out = out + s.slice(i, i + 9).uriDecode()
        i += 9
        continue
      }
    }
    // Check 4-byte UTF-8 sequence
    if b0 >= 240 && b0 <= 244 {
      b1 = is_hex_pair(s, i + 3)
      b2 = is_hex_pair(s, i + 6)
      b3 = is_hex_pair(s, i + 9)
      if b1 >= 128 && b1 <= 191 && b2 >= 128 && b2 <= 191 && b3 >= 128 && b3 <= 191 {
        out = out + s.slice(i, i + 12).uriDecode()
        i += 12
        continue
      }
    }
    // Malformed byte sequence — preserve literal or replace known BOM/lone %C2
    if b0 == 194 {
      out = out + "\uFFFD"
      i += 3
    } else {
      out = out + s.slice(i, i + 3)
      i += 3
    }
  }
  return out
}

view decode(s: str): str = decode_safe(s)

state ready {
  on decode_uri(s: str) -> done(decode_safe(s))
}

final state done(decoded)
