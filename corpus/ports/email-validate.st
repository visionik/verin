/// Port of manishsaraan/email-validator (MIT/Unlicense) — Zero-RegExp RFC 5321/5322 Email Validator.
/// Upstream: https://github.com/manishsaraan/email-validator/blob/master/index.js
///
/// Replaces OG's complex nested-quantifier email regex with a linear O(n) character validator:
/// - Enforces RFC 5321 length limits: total <= 254, local <= 64, each domain label <= 63.
/// - Validates local-part allowed atom chars, rejects leading/trailing/consecutive dots,
///   enforces >=2 domain labels with alphabetic-starting TLD >= 2 chars and no leading/trailing `-`.

fn is_alpha(c: str): bool {
  return (c >= "a" && c <= "z") || (c >= "A" && c <= "Z")
}

fn is_alnum(c: str): bool {
  return is_alpha(c) || (c >= "0" && c <= "9")
}

fn is_local_char(c: str): bool {
  if is_alnum(c) { return true }
  return match c {
    "!" | "#" | "$" | "%" | "&" | "'" | "*" | "+" | "-" | "/" | "=" | "?" | "^" | "_" | "`" | "{" | "|" | "}" | "~" => true,
    _ => false,
  }
}

fn validate_email(email: str): bool {
  n = email.len
  if n < 5 || n > 254 { return false }
  at = email.indexOf("@")
  if at <= 0 || at > 64 || at >= n - 3 { return false }
  local = email.slice(0, at)
  domain = email.slice(at + 1, n)
  if domain.has("@") { return false }

  // Validate local part
  if local.starts(".") || local.ends(".") { return false }
  prev_dot = false
  for i in 0..local.len {
    c = local.slice(i, i + 1)
    if c == "." {
      if prev_dot { return false }
      prev_dot = true
    } else if is_local_char(c) {
      prev_dot = false
    } else {
      return false
    }
  }

  // Validate domain labels
  labels = domain.split(".")
  if labels.len < 2 { return false }
  for lbl in labels {
    ln = lbl.len
    if ln == 0 || ln > 63 { return false }
    if lbl.slice(0, 1) == "-" || lbl.slice(ln - 1, ln) == "-" { return false }
    for j in 0..ln {
      c = lbl.slice(j, j + 1)
      if !is_alnum(c) && c != "-" { return false }
    }
  }
  tld = labels[labels.len - 1]
  if tld.len < 2 || !is_alpha(tld.slice(0, 1)) { return false }
  return true
}

view validate(email: str): bool = validate_email(email)

state ready {
  on check(email: str) -> done(validate_email(email))
}

final state done(valid)
