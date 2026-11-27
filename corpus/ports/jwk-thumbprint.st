use crypto
/// RFC 7638 JSON Web Key (JWK) Thumbprint Calculator (MIT License).
/// Spec: https://datatracker.ietf.org/doc/html/rfc7638
///
/// Computes canonical RFC 7638 JWK SHA-256 thumbprints:
/// - Extracts required members in strict lexicographical order per key type (`EC`, `RSA`, `OKP`, `oct`)
/// - Serializes whitespace-free canonical JSON per RFC 7638 §3.2
/// - Hashes with native zero-dep `crypto.sha256` and returns `{ ok, canonical, sha256_hex }`.

fn json_str(v: str): str {
  return "\"" + v.replace("\\", "\\\\").replace("\"", "\\\"") + "\""
}

fn jwk_thumbprint(jwk: record): record {
  if !jwk.has("kty") { return { ok: false, canonical: "", thumbprint: "", error: "missing kty" } }
  kty = str(jwk.kty)
  canon = ""
  if kty == "EC" {
    if !jwk.has("crv") || !jwk.has("x") || !jwk.has("y") {
      return { ok: false, canonical: "", thumbprint: "", error: "missing EC fields" }
    }
    canon = "{\"crv\":" + json_str(str(jwk.crv)) + ",\"kty\":\"EC\",\"x\":" + json_str(str(jwk.x)) + ",\"y\":" + json_str(str(jwk.y)) + "}"
  } else if kty == "RSA" {
    if !jwk.has("e") || !jwk.has("n") {
      return { ok: false, canonical: "", thumbprint: "", error: "missing RSA fields" }
    }
    canon = "{\"e\":" + json_str(str(jwk.e)) + ",\"kty\":\"RSA\",\"n\":" + json_str(str(jwk.n)) + "}"
  } else if kty == "OKP" {
    if !jwk.has("crv") || !jwk.has("x") {
      return { ok: false, canonical: "", thumbprint: "", error: "missing OKP fields" }
    }
    canon = "{\"crv\":" + json_str(str(jwk.crv)) + ",\"kty\":\"OKP\",\"x\":" + json_str(str(jwk.x)) + "}"
  } else if kty == "oct" {
    if !jwk.has("k") {
      return { ok: false, canonical: "", thumbprint: "", error: "missing oct key k" }
    }
    canon = "{\"k\":" + json_str(str(jwk.k)) + ",\"kty\":\"oct\"}"
  } else {
    return { ok: false, canonical: "", thumbprint: "", error: "unsupported kty" }
  }
  return { ok: true, canonical: canon, thumbprint: crypto.sha256(canon), error: "" }
}

view compute(jwk: record): record = jwk_thumbprint(jwk)

state ready {
  on digest(jwk: record) -> done(jwk_thumbprint(jwk))
}

final state done(result)
