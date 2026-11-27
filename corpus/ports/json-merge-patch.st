/// RFC 7396 JSON Merge Patch (MIT License — IETF RFC 7396 `application/merge-patch+json`).
/// Recursive `apply(target, patch)` + `generate(source, target)` using Wave 8 O(1) `type_of(v)`.
/// Structurally immune to JS prototype pollution (`__proto__`, `constructor`, `prototype`).

fn apply_merge_patch(target, patch) {
  if type_of(patch) != "record" {
    return patch
  }
  res = {}
  if type_of(target) == "record" {
    for tk in target.keys() {
      tks = str(tk)
      res = res.set(tks, target[tks])
    }
  }
  for pk in patch.keys() {
    pks = str(pk)
    pv = patch[pks]
    if pv == null {
      if res.has(pks) {
        res = res.del(pks)
      }
    } else {
      cur = res.has(pks) ? res[pks] : {}
      res = res.set(pks, apply_merge_patch(cur, pv))
    }
  }
  return res
}

fn deep_eq(a, b): bool {
  ta = type_of(a)
  tb = type_of(b)
  if ta != tb { return false }
  if ta == "list" {
    if a.len != b.len { return false }
    for i in 0..a.len {
      if !deep_eq(a[i], b[i]) { return false }
    }
    return true
  }
  if ta == "record" {
    ka = a.keys()
    kb = b.keys()
    if ka.len != kb.len { return false }
    for k in ka {
      ks = str(k)
      if !b.has(ks) { return false }
      if !deep_eq(a[ks], b[ks]) { return false }
    }
    return true
  }
  return a == b
}

fn generate_merge_patch(src, dst) {
  if type_of(src) != "record" || type_of(dst) != "record" {
    return dst
  }
  patch = {}
  for sk in src.keys() {
    sks = str(sk)
    if !dst.has(sks) {
      patch = patch.set(sks, null)
    }
  }
  for dk in dst.keys() {
    dks = str(dk)
    dv = dst[dks]
    if !src.has(dks) {
      patch = patch.set(dks, dv)
    } else if !deep_eq(src[dks], dv) {
      patch = patch.set(dks, generate_merge_patch(src[dks], dv))
    }
  }
  return patch
}

view apply(target, patch) = apply_merge_patch(target, patch)
view generate(src, dst) = generate_merge_patch(src, dst)

state ready {
  on patch(target, patch) -> done(apply_merge_patch(target, patch))
}

final state done(result)
