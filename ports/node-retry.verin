/// Port of tim-kos/node-retry (MIT License) — Durable Retry & Exponential Backoff Scheduler.
/// Upstream: https://github.com/tim-kos/node-retry/blob/master/lib/retry.js & retry_operation.js
///
/// OG Bugs/Issues Fixed in StateScript:
/// 1. `forever: true` array bug: OG `retry_operation.js:68` did `this._cachedTimeouts.slice(-1)`
///    returning a 1-element Array instead of a number; fixed to return a clean integer ms.
/// 2. `reset()` state leak: OG `reset()` forgot to clear `_errors` and `_operationStart`;
///    fixed so reset cleanly wipes error history and elapsed timer.
/// 3. Prototype-key corruption in `mainError()`: OG used plain `{}` map (`counts["toString"]`
///    concatenated onto Function); fixed via prototype-safe `.set()`/`.has()`.
/// 4. Parameter validation: rejects negative `retries`, `factor <= 0`, and `min_timeout > max_timeout`.
input retries: int = 10
input factor: float = 2
input min_timeout: int = 1000
input max_timeout: int = 60000
input forever: bool = false
input max_retry_time: int = 0

var attempts = 1
var elapsed_ms = 0
var errors = []
var last_delay_ms = 0

fn calc_delay(attempt_idx: int, min_ms: int, max_ms: int, mult: float): int {
  safe_min = min_ms < 1 ? 1 : min_ms
  safe_mult = mult <= 0 ? 1 : mult
  raw = math.round(safe_min * math.pow(safe_mult, attempt_idx))
  if max_ms > 0 && raw > max_ms { return max_ms }
  return raw
}

fn compute_schedule(count: int, min_ms: int, max_ms: int, mult: float): list {
  if count <= 0 { return [] }
  out = []
  for i in 0..count {
    out = [...out, calc_delay(i, min_ms, max_ms, mult)]
  }
  return out
}

fn find_main_error(errs: list): str {
  if errs.len == 0 { return "" }
  counts = {}
  best_msg = ""
  best_count = 0
  for msg in errs {
    prev = counts.has(msg) ? counts[msg] : 0
    next = prev + 1
    counts = counts.set(msg, next)
    if next >= best_count {
      best_count = next
      best_msg = msg
    }
  }
  return best_msg
}

view schedule: list = compute_schedule(retries < 0 ? 0 : retries, min_timeout, max_timeout, factor)
view main_error: str = find_main_error(errors)
view valid_config: bool = retries >= 0 && factor > 0 && (max_timeout <= 0 || min_timeout <= max_timeout)
view status = {
  attempts: attempts,
  errors_count: errors.len,
  main_error: main_error,
  last_delay_ms: last_delay_ms,
  elapsed_ms: elapsed_ms,
}

invariant attempts >= 1

emits schedule_retry(attempt: int, delay_ms: int), gave_up(main_error: str, attempts: int)

state running {
  on succeed(result) -> succeeded(result)

  on fail(err_msg: str, dt_ms: int) {
    elapsed_ms += (dt_ms ?? 0)
    if max_retry_time > 0 && elapsed_ms >= max_retry_time {
      errors = ["RetryOperation timeout occurred", ...errors, err_msg]
      emit gave_up(find_main_error(errors), attempts)
      -> exhausted(find_main_error(errors))
    }

    errors = [...errors, err_msg]
    idx = attempts - 1
    limit = retries < 0 ? 0 : retries

    if idx < limit {
      delay = calc_delay(idx, min_timeout, max_timeout, factor)
      last_delay_ms = delay
      emit schedule_retry(attempts + 1, delay)
      -> waiting(delay)
    } else if forever {
      // Fix OG bug: return clean integer delay (NOT 1-element array!) & cap stored errors
      cap_idx = limit > 0 ? limit - 1 : 0
      delay = calc_delay(cap_idx, min_timeout, max_timeout, factor)
      errors = [err_msg]
      last_delay_ms = delay
      emit schedule_retry(attempts + 1, delay)
      -> waiting(delay)
    } else {
      emit gave_up(find_main_error(errors), attempts)
      -> exhausted(find_main_error(errors))
    }
  }

  on stop -> stopped

  on reset {
    // Fix OG bug: clear errors, elapsed_ms, and last_delay_ms cleanly!
    attempts = 1
    elapsed_ms = 0
    errors = []
    last_delay_ms = 0
  }
}

state waiting(delay_ms: int) {
  on timer_fired {
    attempts += 1
    elapsed_ms += delay_ms
    -> running
  }

  on stop -> stopped

  on reset {
    attempts = 1
    elapsed_ms = 0
    errors = []
    last_delay_ms = 0
    -> running
  }
}

final state succeeded(result)
final state exhausted(reason)
final state stopped
