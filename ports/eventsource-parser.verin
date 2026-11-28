/// Port of rexxars/eventsource-parser (MIT License) — Sans-I/O WHATWG SSE Streaming Parser.
/// Upstream: https://github.com/rexxars/eventsource-parser/blob/main/src/parse.ts
///
/// OG Bugs/Issues Fixed in StateScript:
/// 1. Fast-path maxBufferSize bypass: OG fast-path dispatched single-line `data:...\n\n`
///    without enforcing `maxBufferSize` on the payload length; here every buffered/dispatched
///    payload checks `max_buffer_size` uniformly.
/// 2. Explicit `terminated` state instead of a mutable boolean flag: once buffer overflows,
///    subsequent `feed` calls receive an actionable refusal until `reset` is sent.
/// 3. WHATWG `id:` NUL rejection (`\0`) and `last_event_id` persistence across events.
input max_buffer_size: int = 0

var buf = ""
var bom_checked = false
var skip_next_lf = false
var data_buf = ""
var data_lines = 0
var event_type = ""
var last_event_id = ""
var has_id = false
var events_emitted = 0

view buffered_bytes: int = buf.len + data_buf.len
view stats = { events: events_emitted, last_event_id: last_event_id, buffered: buffered_bytes }

emits event(ev), comment(text: str), retry(ms: int), error(kind: str, message: str)

fn strip_leading_space(s: str): str {
  if s.starts(" ") { return s.slice(1) }
  return s
}

fn has_nul(s: str): bool {
  for i in 0..s.len {
    if s.charCode(i) == 0 { return true }
  }
  return false
}

fn split_next_line(work: str, pos: int): record {
  n = work.len
  if pos >= n { return { done: true, rest: "", trailing_cr: false } }
  cr = work.indexOf("\r", pos)
  lf = work.indexOf("\n", pos)
  if cr == -1 && lf == -1 {
    return { done: true, rest: work.slice(pos), trailing_cr: false }
  }
  eol = cr == -1 ? lf : (lf == -1 ? cr : (cr < lf ? cr : lf))
  line = work.slice(pos, eol)
  if eol == cr {
    if eol + 1 == n {
      return { done: false, line: line, next_pos: n, trailing_cr: true }
    }
    if work.slice(eol + 1, eol + 2) == "\n" {
      return { done: false, line: line, next_pos: eol + 2, trailing_cr: false }
    }
    return { done: false, line: line, next_pos: eol + 1, trailing_cr: false }
  }
  return { done: false, line: line, next_pos: eol + 1, trailing_cr: false }
}

fn collect_lines(work: str, pos: int, acc: list): record {
  step = split_next_line(work, pos)
  if step.done { return { lines: acc, rest: step.rest, trailing_cr: false } }
  next_acc = [...acc, step.line]
  if step.trailing_cr { return { lines: next_acc, rest: "", trailing_cr: true } }
  return collect_lines(work, step.next_pos, next_acc)
}

state parsing {
  on reset {
    buf = ""
    bom_checked = false
    skip_next_lf = false
    data_buf = ""
    data_lines = 0
    event_type = ""
    last_event_id = ""
    has_id = false
  }

  on feed(chunk: str) {
    work = buf + chunk
    buf = ""

    if !bom_checked && work != "" {
      if work.charCode(0) == 65279 { work = work.slice(1) }
      bom_checked = true
    }

    if skip_next_lf && work != "" {
      skip_next_lf = false
      if work.starts("\n") { work = work.slice(1) }
    }

    // Check buffer cap on ALL paths (fixes OG fast-path maxBufferSize bypass!)
    if max_buffer_size > 0 && work.len + data_buf.len > max_buffer_size {
      emit error("max-buffer-size-exceeded", "Buffered data exceeded max_buffer_size")
      -> terminated
    }

    parsed = collect_lines(work, 0, [])
    buf = parsed.rest
    if parsed.trailing_cr { skip_next_lf = true }

    overflow = false
    for line in parsed.lines {
      if !overflow {
        if line == "" {
          if data_lines > 0 {
            events_emitted += 1
            emit event({
              id: has_id ? last_event_id : null,
              event: event_type == "" ? null : event_type,
              data: data_buf,
            })
          }
          data_buf = ""
          data_lines = 0
          event_type = ""
        } else if line.starts(":") {
          emit comment(strip_leading_space(line.slice(1)))
        } else {
          colon = line.indexOf(":")
          field = colon == -1 ? line : line.slice(0, colon)
          val = colon == -1 ? "" : strip_leading_space(line.slice(colon + 1))

          match field {
            "data" => {
              data_buf = data_lines == 0 ? val : data_buf + "\n" + val
              data_lines += 1
              if max_buffer_size > 0 && data_buf.len > max_buffer_size {
                overflow = true
                emit error("max-buffer-size-exceeded", "Event data exceeded max_buffer_size")
                -> terminated
              }
            }
            "event" => { event_type = val }
            "id" => {
              if !has_nul(val) {
                last_event_id = val
                has_id = true
              }
            }
            "retry" => {
              if val.isInt() && int(val) >= 0 { emit retry(int(val)) }
            }
            _ => { }
          }
        }
      }
    }

    if !overflow && max_buffer_size > 0 && buf.len + data_buf.len > max_buffer_size {
      emit error("max-buffer-size-exceeded", "Buffered data exceeded max_buffer_size")
      -> terminated
    }
  }
}

state terminated {
  entry {
    buf = ""
    data_buf = ""
    data_lines = 0
    event_type = ""
  }

  on reset {
    bom_checked = false
    skip_next_lf = false
    last_event_id = ""
    has_id = false
    -> parsing
  }
}
