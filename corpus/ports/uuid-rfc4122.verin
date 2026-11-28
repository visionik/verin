use crypto
/// Port of uuidjs/uuid (MIT License) — RFC 4122 / RFC 9562 UUID Validator, Parser & Generator.
/// Upstream: https://github.com/uuidjs/uuid/blob/main/src/parse.ts
///
/// Zero-RegExp RFC 4122 / RFC 9562 UUID toolkit:
/// - `validate(s)`: linear-time format, hyphen, version (1..8 or nil/max), and RFC 4122 variant check
/// - `parse(s)`: decodes 36-char UUID into 16 byte integers
/// - `stringify(bytes)`: encodes 16 byte integers into canonical lowercase `8-4-4-4-12` UUID string
/// - `version(s)`: extracts RFC version number (0..8)
/// - `from_name(ns, name)`: deterministic RFC 9562 v8/SHA-256 name-based UUID generator.

fn hex_val(c: int): int {
  if c >= 48 && c <= 57 { return c - 48 }
  if c >= 65 && c <= 70 { return c - 55 }
  if c >= 97 && c <= 102 { return c - 87 }
  return -1
}

fn is_valid_uuid(s: str): bool {
  if s.len != 36 { return false }
  if s == "00000000-0000-0000-0000-000000000000" || s.lower() == "ffffffff-ffff-ffff-ffff-ffffffffffff" {
    return true
  }
  for i in 0..36 {
    c = s.charCode(i)
    if i == 8 || i == 13 || i == 18 || i == 23 {
      if c != 45 { return false }
    } else {
      if hex_val(c) < 0 { return false }
    }
  }
  ver = hex_val(s.charCode(14))
  if ver < 1 || ver > 8 { return false }
  variant = hex_val(s.charCode(19))
  return variant >= 8 && variant <= 11
}

fn parse_uuid(s: str): record {
  if !is_valid_uuid(s) { return { ok: false, bytes: [] } }
  out = []
  i = 0
  for _k in 0..16 {
    if i == 8 || i == 13 || i == 18 || i == 23 { i += 1 }
    hi = hex_val(s.charCode(i))
    lo = hex_val(s.charCode(i + 1))
    out = [...out, hi * 16 + lo]
    i += 2
  }
  return { ok: true, bytes: out }
}

fn stringify_uuid(bs: list): str {
  if bs.len != 16 { return "" }
  hx = "0123456789abcdef"
  out = ""
  for i in 0..16 {
    if i == 4 || i == 6 || i == 8 || i == 10 { out = out + "-" }
    v = math.band(int(bs[i]), 255)
    hi = math.bshr(v, 4)
    lo = math.band(v, 15)
    out = out + hx.slice(hi, hi + 1) + hx.slice(lo, lo + 1)
  }
  return out
}

fn uuid_version(s: str): int {
  if !is_valid_uuid(s) { return -1 }
  return hex_val(s.charCode(14))
}

fn name_uuid(ns: str, name: str): str {
  h = crypto.sha256(ns + ":" + name)
  // Format first 32 hex chars as RFC 9562 v8 (version nibble '8', variant nibble '8'..'b')
  v_nibble = hex_val(h.charCode(16))
  hx = "0123456789abcdef"
  var_c = hx.slice(8 + (v_nibble % 4), 9 + (v_nibble % 4))
  return h.slice(0, 8) + "-" + h.slice(8, 12) + "-8" + h.slice(13, 16) + "-" + var_c + h.slice(17, 20) + "-" + h.slice(20, 32)
}

view validate(s: str): bool = is_valid_uuid(s)
view parse(s: str): record = parse_uuid(s)
view stringify(bs: list): str = stringify_uuid(bs)
view version(s: str): int = uuid_version(s)
view from_name(ns: str, name: str): str = name_uuid(ns, name)

state ready {
  on inspect(s: str) -> done({ valid: is_valid_uuid(s), version: uuid_version(s) })
}

final state done(info)
