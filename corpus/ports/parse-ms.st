/// Port of `parse-ms` (MIT License — sindresorhus/parse-ms@5.0.0).
/// Decomposes milliseconds (including fractional sub-millisecond & negative values) into
/// `{ days, hours, minutes, seconds, milliseconds, microseconds, nanoseconds }`.
/// Pure unboxed IEEE-754 hardware FP arithmetic on LLVM Native and WASM!

fn parse_ms(ms: float): record {
  abs_ms = math.abs(ms)
  base_ms = abs_ms < 9007199254.0 ? ms : (ms % 1000.0)
  scaled_ns = base_ms * 1000000.0
  sign = scaled_ns < 0.0 ? -1.0 : (scaled_ns > 0.0 ? 1.0 : 0.0)
  nudged = (scaled_ns % 1000000.0) + sign * 0.0000001
  total_ns = int(nudged)
  if total_ns > 999999 { total_ns = 999999 }
  if total_ns < -999999 { total_ns = -999999 }
  days = int(ms / 86400000.0)
  hours = int((ms % 86400000.0) / 3600000.0)
  minutes = int((ms % 3600000.0) / 60000.0)
  seconds = int((ms % 60000.0) / 1000.0)
  milliseconds = int(ms % 1000.0)
  microseconds = int(total_ns / 1000.0)
  nanoseconds = int(total_ns % 1000.0)
  return {
    days: days,
    hours: hours,
    minutes: minutes,
    seconds: seconds,
    milliseconds: milliseconds,
    microseconds: microseconds,
    nanoseconds: nanoseconds
  }
}

view parse(ms: float): record = parse_ms(ms)

state ready {
  on split(ms: float) -> done(parse_ms(ms))
}

final state done(parts)
