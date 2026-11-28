/// Port of `klona/json` (MIT License — lukeed/klona).
/// Fast structural deep cloner for JSON values (records, lists, primitives).
/// Uses Wave 8 O(1) zero-allocation `type_of(v)` NaN-box tag inspection
/// and is structurally immune to JS `__proto__` prototype pollution.

fn clone_val(val) {
  t = type_of(val)
  if t == "list" {
    out = []
    for item in val {
      out = [...out, clone_val(item)]
    }
    return out
  }
  if t == "record" {
    out = {}
    for k in val.keys() {
      ks = str(k)
      out = out.set(ks, clone_val(val[ks]))
    }
    return out
  }
  return val
}

view clone(val) = clone_val(val)

state ready {
  on copy(val) -> done(clone_val(val))
}

final state done(cloned)
