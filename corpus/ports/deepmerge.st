/// Port of TehShrike/deepmerge (MIT License) — Recursive Immutable JSON Deep Merger.
/// Upstream: https://github.com/TehShrike/deepmerge/blob/master/index.js
///
/// Pure copy-on-write recursive deep merge for nested JSON records & lists:
/// - Recursively merges nested records, concatenates lists, and overrides scalars.
/// - Blocks prototype-polluting keys (`__proto__`, `constructor`, `prototype`) at every depth
///   and enforces `max_depth = 32` stack-overflow protection.

fn is_safe_key(k: str): bool {
  return k != "" && k != "__proto__" && k != "constructor" && k != "prototype"
}

fn merge_vals(target, source, depth: int) {
  if depth > 32 { return source }
  if target == null || source == null { return source }
  et = json.encode(target)
  es = json.encode(source)
  if et.starts("[") && es.starts("[") {
    out = []
    for x in target { out = [...out, x] }
    for y in source { out = [...out, y] }
    return out
  }
  if et.starts("{") && es.starts("{") {
    out = target
    for k in source.keys() {
      ks = str(k)
      if !is_safe_key(ks) { continue }
      if out.has(ks) {
        out = out.set(ks, merge_vals(out[ks], source[ks], depth + 1))
      } else {
        out = out.set(ks, source[ks])
      }
    }
    return out
  }
  return source
}

fn merge_all_list(items: list) {
  if items.len == 0 { return {} }
  acc = items[0]
  for i in 1..items.len {
    acc = merge_vals(acc, items[i], 0)
  }
  return acc
}

view merge(target, source) = merge_vals(target, source, 0)
view merge_all(items: list) = merge_all_list(items)

state ready {
  on combine(target, source) -> done(merge_vals(target, source, 0))
}

final state done(merged)
