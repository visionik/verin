/// Counting Bloom Filter Statechart with Insert + Delete (MIT License).
/// Supports probabilistic membership testing AND safe element deletion via 4-bit saturated
/// bucket counters using Wave 9 hardware `math.imul` + `math.rotl` double-hashing!

input num_buckets: int = 256
input num_hashes: int = 3

var buckets: record = {}
var item_count: int = 0

invariant item_count >= 0

fn hash_fnv(s: str, seed: int): int {
  h = math.uadd(2166136261, seed)
  for i in 0..s.len {
    h = math.imul(math.bxor(h, s.charCode(i)), 16777619)
  }
  return h
}

fn hash_rot(s: str, seed: int): int {
  h = math.uadd(374761393, seed)
  for i in 0..s.len {
    h = math.imul(math.rotl(math.uadd(h, s.charCode(i)), 7), 2654435761)
  }
  return h
}

fn bucket_idx(h1: int, h2: int, k: int, m: int): str {
  idx = math.uadd(h1, math.imul(k, h2)) % m
  return str(idx)
}

view has(key: str): bool {
  h1 = hash_fnv(key, 0)
  h2 = hash_rot(key, 17)
  for k in 0..num_hashes {
    b = bucket_idx(h1, h2, k, num_buckets)
    if (buckets[b] ?? 0) <= 0 { return false }
  }
  return true
}

view count(): int = item_count

state active {
  on add(key: str) {
    h1 = hash_fnv(key, 0)
    h2 = hash_rot(key, 17)
    for k in 0..num_hashes {
      b = bucket_idx(h1, h2, k, num_buckets)
      cur = buckets[b] ?? 0
      if cur < 15 { buckets = buckets.set(b, cur + 1) }
    }
    item_count += 1
  }
  on remove(key: str) {
    h1 = hash_fnv(key, 0)
    h2 = hash_rot(key, 17)
    present = true
    for k in 0..num_hashes {
      b = bucket_idx(h1, h2, k, num_buckets)
      if (buckets[b] ?? 0) <= 0 {
        present = false
        break
      }
    }
    if !present { return }
    for k in 0..num_hashes {
      b = bucket_idx(h1, h2, k, num_buckets)
      cur = buckets[b] ?? 0
      if cur > 1 { buckets = buckets.set(b, cur - 1) } else { buckets = buckets.del(b) }
    }
    if item_count > 0 { item_count -= 1 }
  }
}
