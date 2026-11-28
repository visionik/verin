/// Port of validatorjs/validator.js `isFQDN` (MIT License) — RFC 1035/1123 Domain Name Validator.
/// Upstream: https://github.com/validatorjs/validator.js/blob/master/src/lib/isFQDN.js
///
/// Zero-RegExp strict FQDN / DNS domain validator:
/// - Enforces RFC 1035 total length <= 253 and per-label length 1..63.
/// - Validates ASCII alphanumeric + internal hyphens (rejects leading/trailing `-` and spaces),
///   optional wildcard `*.` prefix, optional trailing `.`, and non-numeric TLD (2+ letters or `xn--` Punycode).

fn is_alpha(c: str): bool {
  return (c >= "a" && c <= "z") || (c >= "A" && c <= "Z")
}

fn is_digit(c: str): bool {
  return c >= "0" && c <= "9"
}

fn is_valid_tld(tld: str): bool {
  n = tld.len
  if n < 2 || n > 63 { return false }
  low = tld.lower()
  if low.starts("xn--") {
    if n < 5 { return false }
    for i in 4..n {
      c = low.slice(i, i + 1)
      if !is_alpha(c) && !is_digit(c) && c != "-" { return false }
    }
    return low.slice(n - 1, n) != "-"
  }
  for i in 0..n {
    if !is_alpha(low.slice(i, i + 1)) { return false }
  }
  return true
}

fn check_fqdn(raw: str, require_tld: bool, allow_wildcard: bool, allow_trailing_dot: bool): bool {
  s = raw
  if s == "" { return false }
  if allow_trailing_dot && s.ends(".") { s = s.slice(0, s.len - 1) }
  if allow_wildcard && s.starts("*.") { s = s.slice(2, s.len) }
  if s == "" || s.len > 253 { return false }
  parts = s.split(".")
  if require_tld && parts.len < 2 { return false }
  tld = parts[parts.len - 1]
  if require_tld && !is_valid_tld(tld) { return false }
  for part in parts {
    plen = part.len
    if plen == 0 || plen > 63 { return false }
    if part.slice(0, 1) == "-" || part.slice(plen - 1, plen) == "-" { return false }
    for i in 0..plen {
      c = part.slice(i, i + 1)
      if !is_alpha(c) && !is_digit(c) && c != "-" { return false }
    }
  }
  return true
}

view is_fqdn(domain: str, require_tld: bool = true, allow_wildcard: bool = false, allow_trailing_dot: bool = false): bool = check_fqdn(domain, require_tld, allow_wildcard, allow_trailing_dot)

state ready {
  on validate(domain: str) -> done(check_fqdn(domain, true, false, false))
}

final state done(valid)
