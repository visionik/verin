/// Distributed Fixed-Window Rate Limiter Statechart (MIT License).
/// Models a production API rate limiter with automatic window rollover, quota tracking,
/// rejection counters, explicit `open` / `throttled` states, and formal safety invariants!

input max_requests: int = 100
input window_ms: int = 60000

var window_start: int = 0
var count: int = 0
var allowed_total: int = 0
var denied_total: int = 0

invariant count >= 0 && count <= max_requests
invariant allowed_total >= 0 && denied_total >= 0

view remaining(): int = max_requests - count
view stats(): record = {
  count: count,
  remaining: max_requests - count,
  window_start: window_start,
  allowed: allowed_total,
  denied: denied_total
}

state open {
  on acquire(now_ms: int, cost: int) {
    if now_ms >= window_start + window_ms {
      window_start = now_ms - (now_ms % window_ms)
      count = 0
    }
    if count + cost <= max_requests {
      count += cost
      allowed_total += 1
      emit allowed(max_requests - count)
      if count == max_requests {
        -> throttled
      }
    } else {
      denied_total += 1
      emit rejected(window_start + window_ms - now_ms)
      -> throttled
    }
  }
  on reset(now_ms: int) {
    window_start = now_ms
    count = 0
  }
}

state throttled {
  on acquire(now_ms: int, cost: int) {
    if now_ms >= window_start + window_ms {
      window_start = now_ms - (now_ms % window_ms)
      count = 0
      if cost <= max_requests {
        count = cost
        allowed_total += 1
        emit allowed(max_requests - count)
        if count < max_requests {
          -> open
        }
      } else {
        denied_total += 1
        emit rejected(window_start + window_ms - now_ms)
      }
    } else {
      denied_total += 1
      emit rejected(window_start + window_ms - now_ms)
    }
  }
  on reset(now_ms: int) {
    window_start = now_ms
    count = 0
    -> open
  }
}
