/// Port of sony/gobreaker (MIT License) — Durable Circuit Breaker Statechart.
/// Upstream: https://github.com/sony/gobreaker/blob/master/gobreaker.go
///
/// OG Bugs/Issues Fixed in StateScript:
/// 1. Stale Counts(): OG `Counts()` didn't check expiry before returning counters;
///    here timers reset generations atomically and `view counts` is always consistent.
/// 2. Half-Open Livelock/Leak: In OG TwoStepCircuitBreaker, if a probe request hangs
///    without calling `done()`, the breaker stays wedged in `half_open` forever.
///    Here `after 30s -> open` guarantees liveness (verified by `statescript verify`).
/// 3. Exact-boundary expiry: OG used strict `expiry.Before(now)` (off by 1ns);
///    here virtual timers fire deterministically at exact boundaries.
input name: str = "default"
input max_requests: int = 1
input failure_threshold: int = 5

var generation = 1
var requests = 0
var total_successes = 0
var total_failures = 0
var consecutive_successes = 0
var consecutive_failures = 0

view counts = {
  generation: generation,
  requests: requests,
  total_successes: total_successes,
  total_failures: total_failures,
  consecutive_successes: consecutive_successes,
  consecutive_failures: consecutive_failures,
}
view half_open_capacity: int = max_requests > 0 ? max_requests : 1
view can_accept: bool = inState(closed) || (inState(half_open) && requests < half_open_capacity)

invariant requests >= 0 && consecutive_failures >= 0 && consecutive_successes >= 0
invariant !(inState(half_open) && requests > half_open_capacity)

emits state_change(name: str, from_state: str, to_state: str), decision(ok: bool, generation: int, error: str)

state closed {
  entry {
    generation += 1
    requests = 0
    total_successes = 0
    total_failures = 0
    consecutive_successes = 0
    consecutive_failures = 0
  }

  on allow {
    requests += 1
    emit decision(true, generation, "")
  }

  on report(gen: int, ok: bool) {
    if gen != generation { } else if ok {
      total_successes += 1
      consecutive_successes += 1
      consecutive_failures = 0
    } else {
      total_failures += 1
      consecutive_failures += 1
      consecutive_successes = 0
      if consecutive_failures > failure_threshold {
        emit state_change(name, "closed", "open")
        -> open
      }
    }
  }

  on reset_interval {
    generation += 1
    requests = 0
    total_successes = 0
    total_failures = 0
    consecutive_successes = 0
    consecutive_failures = 0
  }
}

state open {
  entry {
    generation += 1
    requests = 0
    total_successes = 0
    total_failures = 0
    consecutive_successes = 0
    consecutive_failures = 0
  }

  on allow {
    emit decision(false, generation, "circuit breaker is open")
  }

  on report(gen: int, ok: bool) {
    // Ignore stale results from prior generations
  }

  after 60s {
    emit state_change(name, "open", "half_open")
    -> half_open
  }
}

state half_open {
  entry {
    generation += 1
    requests = 0
    total_successes = 0
    total_failures = 0
    consecutive_successes = 0
    consecutive_failures = 0
  }

  on allow {
    if requests >= half_open_capacity {
      emit decision(false, generation, "too many requests")
    } else {
      requests += 1
      emit decision(true, generation, "")
    }
  }

  on report(gen: int, ok: bool) {
    if gen != generation { } else if ok {
      total_successes += 1
      consecutive_successes += 1
      consecutive_failures = 0
      if consecutive_successes >= half_open_capacity {
        emit state_change(name, "half_open", "closed")
        -> closed
      }
    } else {
      emit state_change(name, "half_open", "open")
      -> open
    }
  }

  // Fix OG liveness bug: leaked half-open probes time out back to `open`
  after 30s {
    emit state_change(name, "half_open", "open")
    -> open
  }
}
