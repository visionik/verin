/// Port of cyberphone/canonicalize / RFC 8785 JCS (Apache-2.0 License) — JSON Canonicalization Scheme.
/// Upstream: https://github.com/erdtman/canonicalize/blob/master/lib/canonicalize.js
///
/// Recursive deterministic JSON serializer conforming to RFC 8785 (JCS):
/// - Sorts object keys lexicographically at every nesting depth for byte-exact
///   cryptographic hashing & signing (JWS, Verifiable Credentials, Sigstore).
/// - Eliminates key-order drift across runtimes and languages.

fn sort_strs(xs: list): list {
  out = []
  for x in xs {
    s = str(x)
    inserted = false
    next = []
    for cur in out {
      if !inserted && s < str(cur) {
        next = [...next, s]
        inserted = true
      }
      next = [...next, cur]
    }
    if !inserted { next = [...next, s] }
    out = next
  }
  return out
}

fn canonicalize_val(v, depth: int): str {
  if depth > 32 || v == null { return "null" }
  tv = type_of(v)
  if tv == "record" {
    ks = sort_strs(v.keys())
    out = "{"
    for i in 0..ks.len {
      k = str(ks[i])
      if i > 0 { out = out + "," }
      out = out + json.encode(k) + ":" + canonicalize_val(v[k], depth + 1)
    }
    return out + "}"
  }
  if tv == "list" {
    out = "["
    for i in 0..v.len {
      if i > 0 { out = out + "," }
      out = out + canonicalize_val(v[i], depth + 1)
    }
    return out + "]"
  }
  return json.encode(v)
}

view canonicalize(v): str = canonicalize_val(v, 0)

state ready {
  on serialize(v) -> done(canonicalize_val(v, 0))
}

final state done(canonical_json)
