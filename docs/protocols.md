# StateScript for Protocol Implementations

Protocols—network wire protocols (HTTP, WebSocket, MQTT, Redis RESP, SSH, QUIC, Raft), agent/RPC protocols (MCP, LSP, JSON-RPC, SSE), and business/financial protocols (OAuth2, Sagas, escrow)—are state machines with strict framing, timeouts, and unexpected-message rules.

StateScript makes protocols first-class so you can write a protocol **once**, verify it with deterministic simulation testing, and embed the exact same ~30 KB `.wasm` module in Rust, Go, Python, TypeScript, and browsers.

---

## 1. Five Native Protocol Primitives

### A. Sans-I/O by Construction
A StateScript `protocol` never owns a socket. Incoming frames/bytes arrive via `in` events; outgoing frames, app callbacks, and timers leave via `emit` and `after`/`every`. The compiled `.wasm` runs identically over TCP, WebSockets, stdio, HTTP, or an in-memory fuzzer.

### B. Declarative Binary `frame` Codecs
Inspired by Erlang/Gleam bit-syntax, `frame` compiles at `comptime` into both a bounds-checked **streaming incremental decoder** (`NeedMore | Ok(frame) | Err`) across arbitrary chunk boundaries and a symmetric encoder:

```js
frame Packet {
  version: u4,
  kind:    u4,
  flags:   u8,
  len:     u16be,
  payload: bytes[len],
}
```

### C. Native RFC 5234 `abnf` Streaming Grammars
Most IETF protocols define text wire formats in ABNF. StateScript compiles `abnf` blocks at `comptime` into linear-time, zero-ReDoS streaming WASM parsers—usable in both protocol transitions and agent data pipelines:

```js
abnf HttpLine <<<abnf
  request-line   = method SP request-target SP HTTP-version CRLF
  method         = 1*ALPHA
  request-target = 1*VCHAR
  HTTP-version   = "HTTP/" DIGIT "." DIGIT
abnf>>>

// In a protocol:
on recv(HttpLine { method, request_target }) -> routing(method, request_target)

// In an agent log pipeline:
fs.read("access.log") | lines | parse(HttpLine) | tally(.method)
```

### D. Exhaustiveness & `postpone`
- **Exhaustive handling:** When a protocol declares its `in` event set, every non-final state must handle every event explicitly or declare a fallback (`on _ -> failed("protocol violation")`).
- **`postpone` (Erlang `gen_statem` style):** Stashes an early incoming event (e.g., application data arriving during handshake/rekey) and automatically replays it in FIFO order upon entering the next state.

### E. Virtual `after` / `every` Timers & `invariant`
- `after 5s -> timed_out` (one-shot, auto-cancelled on state `exit`).
- `every 30s { emit tx(Ping) }` (periodic keepalive, auto-cancelled on `exit`).
- `invariant <expr>` checked on every transition during testing/simulation.

---

## 2. Complete Example: Streaming RPC Protocol

```js
protocol MiniRpc {
  frame Wire {
    kind: u8,
    seq:  u32be,
    len:  u16be,
    body: bytes[len],
  }

  in  recv(Wire), send_req(id: int, data: bytes), close
  out tx(Wire),   on_resp(id: int, data: bytes),  closed(reason: str)

  var next_seq = 1
  var inflight = {}

  invariant !(in_state(handshake) && inflight.len > 0)

  state handshake {
    entry { emit tx(Wire { kind: 1, seq: 0, body: b"HELLO/1" }) }

    on recv(Wire { kind: 2, body: b"OK/1" }) -> open
    on recv(Wire { kind: 2, body })          -> failed("bad version")
    on send_req                              { postpone }
    after 5s                                 -> failed("handshake timeout")
    on _                                     -> failed("unexpected frame")
  }

  state open {
    every 30s { emit tx(Wire { kind: 3, seq: next_seq++, body: b"" }) }
    after 90s -> failed("peer idle")

    on send_req(id, data) {
      s = next_seq++
      inflight[s] = id
      emit tx(Wire { kind: 4, seq: s, body: data })
    }

    on recv(Wire { kind: 5, seq, body }) when inflight.has(seq) {
      emit on_resp(inflight.pop(seq), body)
    }

    on recv(Wire { kind: 3, seq }) { emit tx(Wire { kind: 6, seq, body: b"" }) }
    on close                       -> draining
    on _                           -> failed("protocol violation")
  }

  state draining {
    entry { if inflight.len == 0 { -> closed("clean") } }
    on recv(Wire { kind: 5, seq, body }) {
      if inflight.has(seq) { emit on_resp(inflight.pop(seq), body) }
      if inflight.len == 0 { -> closed("clean") }
    }
    after 10s -> closed("drain timeout")
  }

  final state closed(reason: str) { entry { emit closed(reason) } }
  final state failed(reason: str) { entry { emit closed(reason) } }
}
```

---

## 3. Deterministic Simulation Testing (`statescript sim`)

Because every compiled protocol `.wasm` is tiny, pure, and uses virtual timers:
- `statescript sim` instantiates N peers in memory wired through a seeded chaotic network (packet drops, duplicates, reordering, partitions, clock skew).
- `frame` and `abnf` definitions automatically drive valid + boundary + fuzzed wire frame generation.
- Every `invariant` is asserted across 100k+ transitions/sec, and any counterexample replays deterministically from its seed.
