/// Port of Leaky-Bucket Traffic Shaper / GCRA Rate Limiter (MIT License).
/// Reference: Generic Cell Rate Algorithm (RFC / ITU-T I.371) & jhurliman/node-rate-limiter
///
/// Models a durable leaky-bucket traffic shaper with continuous drain rate (`drain_per_sec`):
/// - Strictly enforces `0 <= level <= capacity` via formal `invariant`s.
/// - Handles backward clock jumps safely (zero negative-drain corruption).
/// - Emits `admit(true, wait_ms)` or `admit(false, retry_after_ms)`.

input capacity: int = 100
input drain_per_sec: float = 10.0
input start_ms: int = 0

var level: float = 0.0
var last_ms: int = 0
var admitted = 0
var dropped = 0

invariant capacity >= 1
invariant level >= 0.0
invariant level <= capacity

state shaping {
  entry {
    last_ms = start_ms
    level = 0.0
  }

  on arrive(amount: float, now_ms: int) {
    a = amount > 0.0 ? amount : 1.0
    if now_ms > last_ms {
      dt_sec = (now_ms - last_ms) / 1000.0
      leaked = dt_sec * drain_per_sec
      level = level > leaked ? level - leaked : 0.0
      last_ms = now_ms
    }

    if level + a <= capacity {
      level = level + a
      admitted += 1
      emit admit(true, 0)
    } else {
      dropped += 1
      excess = (level + a) - capacity
      retry_ms = drain_per_sec > 0.0 ? int(math.ceil((excess / drain_per_sec) * 1000.0)) : 1000
      emit admit(false, retry_ms)
    }
  }

  on reset(now_ms: int) {
    level = 0.0
    last_ms = now_ms
  }
}

view stats: record = { level: level, admitted: admitted, dropped: dropped }
