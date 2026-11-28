/// Port of RFC 5869 HKDF-SHA256 Key Derivation Function (MIT License).
/// Spec: https://datatracker.ietf.org/doc/html/rfc5869
///
/// Pure HMAC-based Extract-and-Expand Key Derivation Function (`use crypto`):
/// - `extract(salt, ikm)`: computes `PRK = HMAC-SHA256(salt, ikm)` (using 32-zero default salt when empty).
/// - `expand(prk, info, blocks)`: iteratively computes `T(i) = HMAC-SHA256(prk, T(i-1) || info || i)`
///   producing deterministic key material with zero external crypto dependencies!

use crypto

fn hkdf_extract(salt: str, ikm: str): str {
  s = salt == "" ? "00000000000000000000000000000000" : salt
  return crypto.hmacSha256(s, ikm)
}

fn hkdf_expand(prk: str, info: str, num_blocks: int): str {
  lim = num_blocks < 1 ? 1 : (num_blocks > 16 ? 16 : num_blocks)
  okm = ""
  t_prev = ""
  for i in 1..=lim {
    t_prev = crypto.hmacSha256(prk, t_prev + info + ":" + str(i))
    okm = okm + t_prev
  }
  return okm
}

fn hkdf_derive(salt: str, ikm: str, info: str, num_blocks: int): str {
  prk = hkdf_extract(salt, ikm)
  return hkdf_expand(prk, info, num_blocks)
}

view extract(salt: str, ikm: str): str = hkdf_extract(salt, ikm)
view expand(prk: str, info: str, blocks: int = 2): str = hkdf_expand(prk, info, blocks)
view derive(salt: str, ikm: str, info: str, blocks: int = 2): str = hkdf_derive(salt, ikm, info, blocks)

state ready {
  on derive_key(salt: str, ikm: str, info: str, blocks: int) -> done(hkdf_derive(salt, ikm, info, blocks))
}

final state done(okm_hex)
