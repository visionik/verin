/// Port of animir/node-rate-limiter-flexible Sliding-Window Rate Limiter (ISC License).
/// Reference: https://github.com/animir/node-rate-limiter-flexible
///
/// Sliding-window counter rate limiter statechart combining current + previous window
/// weighted overlap for smooth O(1) memory rate limiting (zero timestamp log allocation!):
/// - `effective = prev_count * (1 - elapsed/window_ms) + cur_count`
/// - Formal safety invariants: `limit >= 1`, `window_ms >= 1`, `cur_count >= 0`, `prev_count >= 0`.
/// - Immune to backward clock jumps (monotonic window clamp).

input limit: int = 100
input window_ms: int = 60000
input start_ms: int = 0

var win_start = 0
var prev_count = 0
var cur_count = 0
var allowed_total = 0
var denied_total = 0

invariant limit >= 1
invariant window_ms >= 1
invariant cur_count >= 0
invariant prev_count >= 0

state active {
  entry {
    win_start = start_ms
  }

  on consume(cost: int, now_ms: int) {
    c = cost > 0 ? cost : 1
    if now_ms > win_start {
      elapsed = now_ms - win_start
      if elapsed >= window_ms * 2 {
        prev_count = 0
        cur_count = 0
        win_start = now_ms - (elapsed % window_ms)
      } else if elapsed >= window_ms {
        prev_count = cur_count
        cur_count = 0
        win_start = win_start + window_ms
      }
    }

    in_win = now_ms > win_start ? now_ms - win_start : 0
    weight = (window_ms - in_win) / window_ms
    if weight < 0.0 { weight = 0.0 }
    if weight > 1.0 { weight = 1.0 }
    effective = prev_count * weight + cur_count

    if effective + c <= limit {
      cur_count += c
      allowed_total += 1
      rem = int(math.floor(limit - (effective + c)))
      emit decision(true, rem)
    } else {
      denied_total += 1
      emit decision(false, 0)
    }
  }

  on reset(now_ms: int) {
    win_start = now_ms
    prev_count = 0
    cur_count = 0
  }
}

view stats: record = { allowed: allowed_total, denied: denied_total, cur: cur_count, prev: prev_count }
