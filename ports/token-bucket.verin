/// Port of jhurliman/node-rate-limiter TokenBucket (MIT License) — Durable Token Bucket Limiter.
/// Upstream: https://github.com/jhurliman/node-rate-limiter/blob/main/src/TokenBucket.ts
///
/// OG Bugs/Issues Fixed in StateScript:
/// 1. `tokensPerInterval === 0` infinite-refill bug: OG `drip()` set `this.content = this.bucketSize`
///    when `tokensPerInterval === 0`, giving UNLIMITED refill while `getWaitTime` divided by 0 (`Infinity`)!
///    Fixed: `tokens_per_interval == 0` drips 0 tokens (no refill) and reports wait `-1` (impossible).
/// 2. `bucketSize === 0` bypass: OG `tryRemoveTokens(count)` returned `true` for ANY `count` when
///    `bucketSize === 0`; fixed so `count > bucket_size` is consistently rejected (`ok: false`).
/// 3. Formal safety invariants: `content >= 0 && content <= bucket_size` verified across all transitions.
input bucket_size: int = 10
input tokens_per_interval: int = 5
input interval_ms: int = 1000
input start_ms: int = 0

var content = 0.0
var last_drip_ms = 0
var accepted_count = 0
var rejected_count = 0

fn calc_dripped(cur: float, last_ms: int, now_ms: int, cap: int, rate_tokens: int, period_ms: int): float {
  if cap <= 0 || rate_tokens <= 0 || period_ms <= 0 {
    return cur > cap ? cap : cur
  }
  dt = now_ms - last_ms
  if dt <= 0 { return cur }
  added = dt * rate_tokens / period_ms
  next = cur + added
  return next > cap ? cap : next
}

view remaining(now_ms: int = 0): float = calc_dripped(content, last_drip_ms, now_ms, bucket_size, tokens_per_interval, interval_ms)

view wait_ms(count: int, now_ms: int = 0): int {
  if count <= 0 { return 0 }
  if count > bucket_size { return -1 } // impossible: exceeds bucket capacity
  avail = calc_dripped(content, last_drip_ms, now_ms, bucket_size, tokens_per_interval, interval_ms)
  if avail >= count { return 0 }
  if tokens_per_interval <= 0 || interval_ms <= 0 { return -1 } // Fix OG bug: no refill possible
  deficit = count - avail
  return math.ceil(deficit * interval_ms / tokens_per_interval)
}

view stats = { content: content, accepted: accepted_count, rejected: rejected_count }

invariant content >= 0 && content <= (bucket_size > 0 ? bucket_size : 0)

emits decision(allowed: bool, remaining: float, wait_ms: int)

state active {
  entry {
    content = 0.0
    last_drip_ms = start_ms
  }

  on try_remove(count: int, now_ms: int) {
    c = int(count)
    t = int(now_ms)
    next = calc_dripped(content, last_drip_ms, t, bucket_size, tokens_per_interval, interval_ms)
    if t > last_drip_ms { last_drip_ms = t }
    content = next

    if c < 0 || c > bucket_size || c > content {
      rejected_count += 1
      w = wait_ms(c, t)
      emit decision(false, content, w)
    } else {
      content = content - c
      accepted_count += 1
      emit decision(true, content, 0)
    }
  }

  on drip(now_ms: int) {
    t = int(now_ms)
    next = calc_dripped(content, last_drip_ms, t, bucket_size, tokens_per_interval, interval_ms)
    if t > last_drip_ms { last_drip_ms = t }
    content = next
  }

  on reset(now_ms: int) {
    content = 0.0
    last_drip_ms = int(now_ms ?? 0)
    accepted_count = 0
    rejected_count = 0
  }
}
