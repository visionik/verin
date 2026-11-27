/// Port of jasondavies/bloomfilter.js (BSD-3-Clause License) — Double-Hashing Bloom Filter.
/// Upstream: https://github.com/jasondavies/bloomfilter.js/blob/master/bloomfilter.js
///
/// Durable probabilistic set membership statechart using Kirsch-Mitzenmacher double hashing:
/// - `h_i(x) = (h1(x) + i * h2(x)) % m` over FNV-1a + DJB2 32-bit hashes
/// - Uses hardware bitwise `math.bxor`/`math.band`/`math.bshl` for compact bitset buckets
/// - Enforces `m >= 32`, `k >= 1`, `inserted >= 0` invariants.

input num_bits: int = 256
input num_hashes: int = 4

var buckets = {}
var inserted = 0

invariant num_bits >= 32
invariant num_hashes >= 1
invariant inserted >= 0

fn fnv1a_32(s: str): int {
  h = 2166136261
  for i in 0..s.len {
    c = s.charCode(i)
    h = math.bxor(h, c)
    h = (h * 16777619) % 4294967296
  }
  return h
}

fn djb2_32(s: str): int {
  h = 5381
  for i in 0..s.len {
    c = s.charCode(i)
    h = (h * 33 + c) % 4294967296
  }
  return h == 0 ? 1 : h
}

fn test_member(bk: record, item: str, m: int, k: int): bool {
  h1 = fnv1a_32(item)
  h2 = djb2_32(item)
  for i in 0..k {
    pos = (h1 + i * h2) % m
    if pos < 0 { pos += m }
    word_k = str(int(math.floor(pos / 30)))
    bit = math.bshl(1, pos % 30)
    if !bk.has(word_k) { return false }
    w = int(bk[word_k])
    if math.band(w, bit) == 0 { return false }
  }
  return true
}

state ready {
  on add(item: str) {
    h1 = fnv1a_32(item)
    h2 = djb2_32(item)
    for i in 0..num_hashes {
      pos = (h1 + i * h2) % num_bits
      if pos < 0 { pos += num_bits }
      word_k = str(int(math.floor(pos / 30)))
      bit = math.bshl(1, pos % 30)
      cur = buckets.has(word_k) ? int(buckets[word_k]) : 0
      buckets = buckets.set(word_k, math.bor(cur, bit))
    }
    inserted += 1
  }

  on clear {
    buckets = {}
    inserted = 0
  }
}

view might_contain(item: str): bool = test_member(buckets, item, num_bits, num_hashes)
view stats: record = { inserted: inserted, bits: num_bits, hashes: num_hashes }
