use crypto
/// Port of jshttp/basic-auth (MIT License) — RFC 7617 HTTP Basic Authentication Parser & Verifier.
/// Upstream: https://github.com/jshttp/basic-auth/blob/master/index.js
///
/// Zero-RegExp RFC 7617 HTTP Basic auth parser, formatter & constant-time verifier:
/// - `parse(header)`: validates case-insensitive `Basic` scheme + Base64 token68, splits first `:` (preserves `:` in passwords)
/// - `format(name, pass)`: produces `"Basic " + crypto.base64(name + ":" + pass)`
/// - `verify(header, user, pass)`: timing-attack-safe verification using `crypto.eq`.

fn parse_basic(header: str): record {
  s = header.trim()
  if s.len < 7 { return { ok: false, name: "", pass: "" } }
  sp = s.indexOf(" ")
  if sp != 5 { return { ok: false, name: "", pass: "" } }
  if s.slice(0, 5).lower() != "basic" { return { ok: false, name: "", pass: "" } }
  tok = s.slice(6).trim()
  if tok == "" { return { ok: false, name: "", pass: "" } }
  decoded = crypto.base64Decode(tok)
  col = decoded.indexOf(":")
  if col < 0 { return { ok: false, name: "", pass: "" } }
  return { ok: true, name: decoded.slice(0, col), pass: decoded.slice(col + 1) }
}

fn format_basic(name: str, pass: str): str {
  return "Basic " + crypto.base64Encode(name + ":" + pass)
}

fn verify_basic(header: str, expected_user: str, expected_pass: str): bool {
  parsed = parse_basic(header)
  if !parsed.ok { return false }
  u_ok = crypto.eq(str(parsed.name), expected_user)
  p_ok = crypto.eq(str(parsed.pass), expected_pass)
  return u_ok && p_ok
}

view parse(header: str): record = parse_basic(header)
view format(name: str, pass: str): str = format_basic(name, pass)
view verify(header: str, user: str, pass: str): bool = verify_basic(header, user, pass)

state ready {
  on authenticate(header: str) -> done(parse_basic(header))
}

final state done(creds)
