/// Port of TTL-Expiring LRU Cache Statechart (MIT License).
/// Spec: Bounded capacity + per-entry millisecond TTL expiration + O(1) CoW LRU eviction.
///
/// Formally verified durable cache statechart:
/// - Tracks `order` (LRU->MRU), `vals`, and `expires` timestamps.
/// - `put(key, val, now_ms, ttl_ms)`: updates/promotes key, evicting least-recently-used
///   key when `order.len >= max_size`.
/// - `get(key, now_ms)`: checks TTL expiration (evicts stale entry on read!), promotes fresh
///   hit to MRU, and emits `result(hit, value)`.
/// - Formal `invariant`s prove `order.len <= max_size`, `hits >= 0`, `misses >= 0`, `evictions >= 0`.

input max_size: int = 64

var order: list = []
var vals: record = {}
var expires: record = {}
var hits: int = 0
var misses: int = 0
var evictions: int = 0

invariant order.len <= max_size
invariant hits >= 0
invariant misses >= 0
invariant evictions >= 0

view size(): int = order.len
view stats(): record = { size: order.len, hits: hits, misses: misses, evictions: evictions }
view peek(key: str, now_ms: int): record {
  if !vals.has(key) { return { hit: false, value: null } }
  exp = int(expires[key])
  if exp > 0 && now_ms >= exp { return { hit: false, value: null } }
  return { hit: true, value: vals[key] }
}

state active {
  on put(key: str, val, now_ms: int, ttl_ms: int) {
    exp = ttl_ms > 0 ? now_ms + ttl_ms : 0
    if vals.has(key) {
      vals = vals.set(key, val)
      expires = expires.set(key, exp)
      order = [...(order | where(. != key)), key]
      return
    }
    if order.len >= max_size && max_size > 0 {
      victim = str(order[0])
      order = [...order.slice(1), key]
      vals = vals.del(victim)
      expires = expires.del(victim)
      vals = vals.set(key, val)
      expires = expires.set(key, exp)
      evictions += 1
      return
    }
    if max_size > 0 {
      order = [...order, key]
      vals = vals.set(key, val)
      expires = expires.set(key, exp)
    }
  }
  on get(key: str, now_ms: int) {
    if !vals.has(key) {
      misses += 1
      emit result(false, null)
      return
    }
    exp = int(expires[key])
    if exp > 0 && now_ms >= exp {
      order = order | where(. != key)
      vals = vals.del(key)
      expires = expires.del(key)
      misses += 1
      evictions += 1
      emit result(false, null)
      return
    }
    order = [...(order | where(. != key)), key]
    hits += 1
    emit result(true, vals[key])
  }
}
