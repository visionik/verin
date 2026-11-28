/// Port of `parse-ms` (MIT License — sindresorhus/parse-ms@5.0.0).
/// Idiomatic StateScript v0.5: packed nominal `struct DurationParts` (zero hash table,
/// fixed-offset GEP layout, auto-JSON serialization at view/CLI boundary!).

struct DurationParts {
  days: i64,
  hours: i64,
  minutes: i64,
  seconds: i64,
  milliseconds: i64,
  microseconds: i64,
  nanoseconds: i64
}

fn parse_ms(ms: f64): DurationParts {
  abs_ms = math.abs(ms)
  base_ms = abs_ms < 9_007_199_254.0 ? ms : (ms % 1000.0)
  scaled_ns = base_ms * 1_000_000.0
  sign = scaled_ns < 0.0 ? -1.0 : (scaled_ns > 0.0 ? 1.0 : 0.0)
  nudged = (scaled_ns % 1_000_000.0) + sign * 0.0000001
  total_ns = int(nudged)
  if total_ns > 999_999 { total_ns = 999_999 }
  if total_ns < -999_999 { total_ns = -999_999 }
  days = int(ms / 86_400_000.0)
  hours = int((ms % 86_400_000.0) / 3_600_000.0)
  minutes = int((ms % 3_600_000.0) / 60_000.0)
  seconds = int((ms % 60_000.0) / 1000.0)
  milliseconds = int(ms % 1000.0)
  microseconds = int(total_ns / 1000.0)
  nanoseconds = int(total_ns % 1000.0)
  return DurationParts { days, hours, minutes, seconds, milliseconds, microseconds, nanoseconds }
}

view parse(ms: f64): DurationParts = parse_ms(ms)

state ready {
  on split(ms: f64) -> done(parse_ms(ms))
}

final state done(parts)
