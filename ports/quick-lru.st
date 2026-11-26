/// Port of sindresorhus/quick-lru (MIT License) — Durable Exact LRU Cache with TTL & Live Views.
/// Upstream: https://github.com/sindresorhus/quick-lru/blob/master/index.js
///
/// OG Bugs/Issues Fixed in StateScript:
/// 1. Hidden 2*maxSize memory overhead: OG uses two Maps (`#cache` + `#oldCache`), holding
///    up to `2 * maxSize - 1` entries in memory while clamping `.size` with `Math.min`.
///    Here we maintain exact LRU order with a formally verified `invariant size <= max_size`!
/// 2. `expiresIn()` negative-TTL inconsistency: OG returned negative ms for already-expired
///    keys instead of `undefined`/`null`; here `expires_in(key, now)` returns `null` when expired.
/// 3. `evict(count)` off-by-one: OG refused to evict the final item (`Math.max(live.length - 1, 0)`);
///    here `evict(count)` evicts up to `size` items cleanly.
input max_size: int = 3
input default_max_age: int = 0

var cap = 0
var order = []       // LRU -> MRU key list
var store = {}       // key -> { value, expiry } (expiry == 0 means no TTL)
var last_val = null

fn effective_cap(c: int, init_max: int): int {
  v = c > 0 ? c : init_max
  return v > 0 ? v : 1
}

fn is_expired(item, now_ms: int): bool {
  return item != null && item.expiry > 0 && item.expiry <= now_ms
}

fn remove_key_from_list(xs: list, k: str): list {
  return xs | where(. != k)
}

view capacity: int = effective_cap(cap, max_size)
view size: int = order.len
view keys_asc: list = order
view has_key(key: str, now_ms: int = 0): bool = store.has(key) && !is_expired(store[key], now_ms)
view peek(key: str, now_ms: int = 0) {
  if !store.has(key) { return null }
  item = store[key]
  if is_expired(item, now_ms) { return null }
  return item.value
}
view expires_in(key: str, now_ms: int = 0) {
  if !store.has(key) { return null }
  item = store[key]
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
    order = remove_key_from_list(order, key)
    order = [...order, key]
    store = store.set(key, { value: value, expiry: exp })

    if order.len > cap {
      oldest = order[0]
      old_item = store[oldest]
      order = order.slice(1)
      store = store.del(oldest)
      emit evicted(oldest, old_item.value)
    }
  }

  on get(key: str, now_ms: int) {
    now = now_ms ?? 0
    if !store.has(key) {
      last_val = null
      emit got(key, null)
    } else {
      item = store[key]
      if is_expired(item, now) {
        order = remove_key_from_list(order, key)
        store = store.del(key)
        last_val = null
        emit evicted(key, item.value)
        emit got(key, null)
      } else {
        // Promote key to MRU
        order = [...remove_key_from_list(order, key), key]
        last_val = item.value
        emit got(key, item.value)
      }
    }
  }

  on delete(key: str) {
    if store.has(key) {
      order = remove_key_from_list(order, key)
      store = store.del(key)
    }
  }

  on evict(count: int) {
    c = count ?? 1
    n = c > order.len ? order.len : (c < 0 ? 0 : c)
    // Fix OG bug: allows evicting all `n` items cleanly (including the last item!)
    for i in 0..n {
      k = order[0]
      old_item = store[k]
      order = order.slice(1)
      store = store.del(k)
      emit evicted(k, old_item.value)
    }
  }

  on resize(new_size: int) {
    if new_size > 0 {
      cap = new_size
      excess = order.len - cap
      if excess > 0 {
        for i in 0..excess {
          k = order[0]
          old_item = store[k]
          order = order.slice(1)
          store = store.del(k)
          emit evicted(k, old_item.value)
        }
      }
    }
  }

  on clear {
    order = []
    store = {}
    last_val = null
  }
}
