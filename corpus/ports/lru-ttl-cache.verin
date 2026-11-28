/// Port of TTL-Expiring LRU Cache Statechart (MIT License) (v0.6 S2).
/// Spec: Bounded capacity + per-entry millisecond TTL expiration + O(1) native `map.lru` eviction.
///
/// Formally verified durable cache statechart backed by native O(1) `map.lru(cap: max_size)`:
/// - Zero O(N) list filtering on `get` or `put` — MRU promotion and LRU eviction are strictly O(1).
/// - Formal `invariant`s prove `vals.len <= max_size`, `hits >= 0`, `misses >= 0`, `evictions >= 0`.

input max_size: i32 = 64

var vals = map.lru(cap: max_size)
var expires = map.new(cap: max_size)
var hits: i32 = 0
var misses: i32 = 0
var evictions: i32 = 0

invariant vals.len <= max_size
invariant hits >= 0
invariant misses >= 0
invariant evictions >= 0

view size(): i32 = vals.len
view stats(): record = { size: vals.len, hits: hits, misses: misses, evictions: evictions }
view peek(key: str, now_ms: int): record {
  if !vals.has(key) { return { hit: false, value: null } }
  exp = int(expires.peek(key))
  if exp > 0 && now_ms >= exp { return { hit: false, value: null } }
  return { hit: true, value: vals.peek(key) }
}

state active {
  on put(key: str, val, now_ms: int, ttl_ms: int) {
    if max_size <= 0 { return }
    exp = ttl_ms > 0 ? now_ms + ttl_ms : 0
    if vals.has(key) {
      vals.set(key, val)
      expires.set(key, exp)
      return
    }
    if vals.len >= max_size {
      victim = vals.evict()
      if victim != null { expires.del(str(victim.key)) }
      evictions += 1
    }
    vals.set(key, val)
    expires.set(key, exp)
  }
  on get(key: str, now_ms: int) {
    if !vals.has(key) {
      misses += 1
      emit result(false, null)
      return
    }
    exp = int(expires.peek(key))
    if exp > 0 && now_ms >= exp {
      vals.del(key)
      expires.del(key)
      misses += 1
      evictions += 1
      emit result(false, null)
      return
    }
    v = vals.get(key)
    hits += 1
    emit result(true, v)
  }
}
