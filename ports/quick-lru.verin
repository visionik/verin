/// Port of sindresorhus/quick-lru (MIT License) — Durable Exact LRU Cache with TTL & Live Views.
/// Upstream: https://github.com/sindresorhus/quick-lru/blob/master/index.js
///
/// Upgraded to v0.6 native O(1) `map.lru(...)` hash + doubly-linked LRU store:
/// 1. Exact O(1) `set`/`get`/`delete`/`evict`/`resize` with `invariant size <= capacity`
///    (eliminates OG's hidden 2*maxSize two-Map memory overhead).
/// 2. `expires_in(key, now)` returns `null` when expired (fixes OG's negative-ms bug).
/// 3. `evict(count)` cleanly evicts up to `size` items including the final item.
input max_size: int = 3
input default_max_age: int = 0

var cap = 0
var cache = map.lru(cap: 1000000)
var last_val = null

fn effective_cap(c: int, init_max: int): int {
  v = c > 0 ? c : init_max
  return v > 0 ? v : 1
}

fn is_expired(item, now_ms: int): bool {
  return item != null && item.expiry > 0 && item.expiry <= now_ms
}

view capacity: int = effective_cap(cap, max_size)
view size: int = cache.len
view keys_asc: list = cache.keys()
view has_key(key: str, now_ms: int = 0): bool = cache.has(key) && !is_expired(cache.peek(key), now_ms)
view peek(key: str, now_ms: int = 0) {
  item = cache.peek(key)
  if item == null || is_expired(item, now_ms) { return null }
  return item.value
}
view expires_in(key: str, now_ms: int = 0) {
  item = cache.peek(key)
  if item == null { return null }
  if item.expiry <= 0 { return -1 } // -1 denotes infinite / no expiry
  rem = item.expiry - now_ms
  // Fix OG bug: expired keys return null, NEVER negative ms!
  if rem <= 0 { return null }
  return rem
}

invariant size <= capacity && size >= 0

emits evicted(key: str, value), got(key: str, value)

state active {
  entry {
    cap = max_size > 0 ? max_size : 1
  }

  on set(key: str, value, now_ms: int, ttl_ms: int) {
    now = now_ms ?? 0
    ttl = ttl_ms ?? 0
    eff_ttl = ttl > 0 ? ttl : default_max_age
    exp = eff_ttl > 0 ? now + eff_ttl : 0
    cache = cache.set(key, { value: value, expiry: exp })

    if cache.len > cap {
      ev = cache.evict()
      if ev != null {
        emit evicted(ev.key, ev.value.value)
      }
    }
  }

  on get(key: str, now_ms: int) {
    now = now_ms ?? 0
    item = cache.get(key)
    if item == null {
      last_val = null
      emit got(key, null)
    } else if is_expired(item, now) {
      _ = cache.del(key)
      last_val = null
      emit evicted(key, item.value)
      emit got(key, null)
    } else {
      last_val = item.value
      emit got(key, item.value)
    }
  }

  on delete(key: str) {
    if cache.has(key) {
      _ = cache.del(key)
    }
  }

  on evict(count: int) {
    c = count ?? 1
    n = c > cache.len ? cache.len : (c < 0 ? 0 : c)
    // Fix OG bug: allows evicting all `n` items cleanly (including the last item!)
    for _i in 0..n {
      ev = cache.evict()
      if ev != null {
        emit evicted(ev.key, ev.value.value)
      }
    }
  }

  on resize(new_size: int) {
    if new_size > 0 {
      cap = new_size
      excess = cache.len - cap
      if excess > 0 {
        for _i in 0..excess {
          ev = cache.evict()
          if ev != null {
            emit evicted(ev.key, ev.value.value)
          }
        }
      }
    }
  }

  on clear {
    cache = map.lru(cap: 1000000)
    last_val = null
  }
}
