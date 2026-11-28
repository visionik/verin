/// Port of jasondavies/bloomfilter.js (BSD-3-Clause License) — Double-Hashing Bloom Filter (v0.6 S2).
/// Upstream: https://github.com/jasondavies/bloomfilter.js/blob/master/bloomfilter.js
///
/// Durable probabilistic set membership statechart backed by native packed `bitset(num_bits)`:
/// - `h_i(x) = (h1(x) + i * h2(x)) % m` over FNV-1a + DJB2 32-bit hashes using `s.byte(i)` & `wrap.mul`
/// - O(1) durable CoW `bits.set(pos)` / `bits.test(pos)` with hardware bit operations
/// - Enforces `m >= 32`, `k >= 1`, `inserted >= 0` invariants.

input num_bits: i32 = 256
input num_hashes: i32 = 4

var bits = bitset(num_bits)
var inserted: i32 = 0

invariant num_bits >= 32
invariant num_hashes >= 1
invariant inserted >= 0

fn fnv1a_32(s: str): u32 {
  h: u32 = 0x811C_9DC5
  for i in 0..s.len {
    h = h.bxor(s.byte(i)) | wrap.mul(0x0100_0193)
  }
  return h
}

fn djb2_32(s: str): u32 {
  h: u32 = 5381
  for i in 0..s.len {
    h = h.wrap.mul(33).wrap.add(s.byte(i))
  }
  return h == 0 ? 1 : h
}

view might_contain(item: str): bool {
  h1 = fnv1a_32(item)
  h2 = djb2_32(item)
  m = u32(num_bits)
  for i in 0..num_hashes {
    pos = i32(h1.wrap.add(u32(i).wrap.mul(h2)) % m)
    if !bits.test(pos) { return false }
  }
  return true
}

state ready {
  on add(item: str) {
    h1 = fnv1a_32(item)
    h2 = djb2_32(item)
    m = u32(num_bits)
    for i in 0..num_hashes {
      pos = i32(h1.wrap.add(u32(i).wrap.mul(h2)) % m)
      bits.set(pos)
    }
    inserted += 1
  }

  on clear {
    bits = bitset(num_bits)
    inserted = 0
  }
}

view stats: record = { inserted: inserted, bits: num_bits, hashes: num_hashes }
