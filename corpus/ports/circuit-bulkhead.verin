/// Composite Resilience Governor Statechart (MIT License).
/// Combines Circuit Breaker + Bulkhead Concurrency Cap + Token Bucket Rate Limiter in one formally verified statechart:
/// - `closed` -> `open` on consecutive failures >= `fail_threshold`
/// - `open` -> `half_open` once `now_ms >= opened_at + cooldown_ms`
/// - `half_open` -> `closed` on probe success, back to `open` on probe failure
/// - Enforces strict formal safety invariants on every transition:
///   * `0 <= active <= max_concurrent`
///   * `0.0 <= tokens <= burst_cap`
///   * `failures >= 0`.

input max_concurrent: int = 16
input burst_cap: float = 100.0
input refill_per_ms: float = 0.1
input fail_threshold: int = 5
input cooldown_ms: int = 5000

var active = 0
var tokens = 100.0
var last_refill_ms = 0
var failures = 0
var opened_at = 0
var admitted_total = 0
var rejected_total = 0

invariant max_concurrent >= 1
invariant active >= 0
invariant active <= max_concurrent
invariant tokens >= 0.0
invariant tokens <= burst_cap
invariant failures >= 0

fn refilled(cur_tokens: float, last_ms: int, now_ms: int, rate: float, cap: float): float {
  dt = now_ms > last_ms ? float(now_ms - last_ms) : 0.0
  nxt = cur_tokens + dt * rate
  return nxt > cap ? cap : nxt
}

state closed {
  on acquire(now_ms: int) {
    tokens = refilled(tokens, last_refill_ms, now_ms, refill_per_ms, burst_cap)
    if now_ms > last_refill_ms { last_refill_ms = now_ms }
    if active >= max_concurrent || tokens < 1.0 {
      rejected_total += 1
      emit decision(false, active >= max_concurrent ? "bulkhead_full" : "rate_limited")
    } else {
      active += 1
      tokens -= 1.0
      admitted_total += 1
      emit decision(true, "ok")
    }
  }

  on release(ok: bool, now_ms: int) {
    if active > 0 { active -= 1 }
    if ok {
      failures = 0
    } else {
      failures += 1
      if failures >= fail_threshold {
        opened_at = now_ms
        emit tripped(failures)
        -> open
      }
    }
  }
}

state open {
  on acquire(now_ms: int) {
    if now_ms >= opened_at + cooldown_ms && active < max_concurrent {
      active += 1
      admitted_total += 1
      emit decision(true, "half_open_probe")
      -> half_open
    } else {
      rejected_total += 1
      emit decision(false, "circuit_open")
    }
  }

  on release(ok: bool, now_ms: int) {
    if active > 0 { active -= 1 }
  }
}

state half_open {
  on acquire(now_ms: int) {
    rejected_total += 1
    emit decision(false, "probe_in_flight")
  }

  on release(ok: bool, now_ms: int) {
    if active > 0 { active -= 1 }
    if ok {
      failures = 0
      emit recovered()
      -> closed
    } else {
      opened_at = now_ms
      emit tripped(failures)
      -> open
    }
  }
}

view stats: record = { active: active, tokens: tokens, failures: failures, admitted: admitted_total, rejected: rejected_total }
