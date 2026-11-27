/// Counting Bloom Filter Statechart with Insert + Delete (MIT License).
/// Idiomatic StateScript v0.5: hex primes, piped `.bxor`/`.wrap.add`/`.wrap.mul`/`.rotl`,
/// `.byte()`, and clamping counter bounds!

input num_buckets: i32 = 256
input num_hashes: i32 = 3

var buckets: record = {}
var item_count: i32 = 0

invariant item_count >= 0

fn hash_fnv(s: str, seed: u32): u32 {
  h: u32 = u32(0x811C_9DC5).wrap.add(seed)
  for i in 0..s.len {
    h = h | bxor(s.byte(i)) | wrap.mul(0x0100_0193)
  }
  return h
}

fn hash_rot(s: str, seed: u32): u32 {
  h: u32 = u32(0x1656_67B1).wrap.add(seed)
  for i in 0..s.len {
    h = h | wrap.add(s.byte(i)) | rotl(7) | wrap.mul(0x9E37_79B1)
  }
  return h
}

fn bucket_idx(h1: u32, h2: u32, k: u32, m: i32): str {
  return str(h1.wrap.add(k.wrap.mul(h2)) % m)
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

view count(): i32 = item_count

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
