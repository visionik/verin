/// Pub/Sub Server-Sent Events (SSE) Topic Broker & Replay-Buffer Statechart (MIT License).
/// Implements WHATWG Server-Sent Events fan-out + `Last-Event-ID` gapless resume.
///
/// - `subscribe(client_id, topic, last_event_id)`: registers subscriber and replays any missed events > `last_event_id`
/// - `unsubscribe(client_id, topic)`: removes subscriber cleanly
/// - `publish(topic, event_name, payload)`: assigns monotonic `event_id`, appends to bounded history, fans out wire-formatted SSE frames
/// - Formal safety invariants: `max_history >= 1`, `history.len <= max_history`, `next_event_id >= 1`.

input max_history: int = 128

var next_event_id = 1
var subs = {}
var history = []
var published_total = 0
var delivered_total = 0

invariant max_history >= 1
invariant next_event_id >= 1
invariant history.len <= max_history

fn format_sse(eid: int, ev_name: str, payload: str): str {
  wire = "id: " + str(eid) + "\n"
  if ev_name != "" && ev_name != "message" {
    wire = wire + "event: " + ev_name + "\n"
  }
  lines = payload.split("\n")
  for ln in lines {
    wire = wire + "data: " + str(ln) + "\n"
  }
  return wire + "\n"
}

state ready {
  on subscribe(client_id: str, topic: str, last_event_id: int) {
    tk = "t:" + topic
    cur = subs.has(tk) ? subs[tk] : []
    already = false
    for c in cur {
      if c == client_id {
        already = true
        break
      }
    }
    if !already {
      subs = subs.set(tk, [...cur, client_id])
    }
    if last_event_id > 0 {
      for ev in history {
        if ev.topic == topic && int(ev.id) > last_event_id {
          delivered_total += 1
          emit deliver(client_id, ev.wire)
        }
      }
    }
  }

  on unsubscribe(client_id: str, topic: str) {
    tk = "t:" + topic
    if subs.has(tk) {
      nxt = []
      for c in subs[tk] {
        if c != client_id { nxt = [...nxt, c] }
      }
      subs = subs.set(tk, nxt)
    }
  }

  on publish(topic: str, event_name: str, payload: str) {
    eid = next_event_id
    next_event_id += 1
    published_total += 1
    wire = format_sse(eid, event_name, payload)
    entry = { id: eid, topic: topic, wire: wire }
    if history.len >= max_history {
      history = [...history.slice(1), entry]
    } else {
      history = [...history, entry]
    }
    tk = "t:" + topic
    if subs.has(tk) {
      for cid in subs[tk] {
        delivered_total += 1
        emit deliver(cid, wire)
      }
    }
  }
}

view stats: record = { next_id: next_event_id, history_len: history.len, published: published_total, delivered: delivered_total }
