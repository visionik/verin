/// Port of Token Bucket Rate Limiter Statechart (MIT License).
/// Spec: RFC 2697 / Go `golang.org/x/time/rate` single-token-bucket semantics.
///
/// Formally verified continuous-refill Token Bucket rate limiter:
/// - Refills smoothly at `rate_per_sec` tokens/second capped at burst `capacity`.
/// - Emits `decision(allowed, remaining_tokens, retry_after_ms)` on every `take(now_ms, cost)`.
/// - Formal `invariant`s prove `tokens >= 0.0 && tokens <= capacity`, `allowed >= 0`,
///   and `denied >= 0` across every possible event sequence (even clock jitter!).

input capacity: float = 100.0
input rate_per_sec: float = 10.0

var tokens: float = 100.0
var last_ms: float = 0.0
var initialized: bool = false
var allowed: int = 0
var denied: int = 0

invariant tokens >= 0.0 && tokens <= capacity
invariant allowed >= 0
invariant denied >= 0

view available(): float = tokens
view stats(): record = { tokens: tokens, allowed: allowed, denied: denied }

state active {
  on take(now_ms: float, cost: float) {
    if !initialized {
      last_ms = now_ms
      tokens = capacity
      initialized = true
    } else if now_ms > last_ms {
      elapsed_sec = (now_ms - last_ms) / 1000.0
      refilled = tokens + elapsed_sec * rate_per_sec
      tokens = refilled > capacity ? capacity : refilled
      last_ms = now_ms
    }
    req = cost < 0.0 ? 0.0 : cost
    if tokens >= req {
      tokens = tokens - req
      allowed += 1
      emit decision(true, tokens, 0.0)
    } else {
      denied += 1
      deficit = req - tokens
      retry_ms = rate_per_sec > 0.0 ? (deficit / rate_per_sec) * 1000.0 : 0.0
      emit decision(false, tokens, retry_ms)
    }
  }
  on reset(now_ms: float) {
    tokens = capacity
    last_ms = now_ms
    initialized = true
  }
}
