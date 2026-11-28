/// Multi-client Flow-backed TCP HTTP/1.1 Actor Server — zero `\r\n` escapes anywhere!
///
/// Big picture: compiles into 3 isolated `.wasm` actors wired by `flow ActorWebServer`:
///   1. `HttpConn` (per-TCP-socket protocol) — parses raw TCP bytes via `lib/http` & writes responses.
///   2. `AppStore` (singleton shared actor)  — owns global state (`totalHits`, `items`) with serialized FIFO access.
///   3. `Metrics`  (singleton observer)      — counts replies via a non-blocking `informs` tap.
use ./lib/http

// ============================================================================
// 1. SHARED ACTOR: `AppStore` (1 singleton instance shared by all TCP clients)
// ============================================================================
machine AppStore {
  // Durable machine state (persisted across restarts when `--snapshot store.json` is passed).
  var totalHits = 0
  var items = []

  // Safety invariant checked after EVERY step (and verified exhaustively by `statescript verify`).
  invariant totalHits >= 0

  state ready {
    // Serialized FIFO mailbox: zero locks and zero races even under 100 concurrent TCP sockets.
    on ask(req) {
      totalHits += 1
      match req {
        { method: "GET", target: "/hits", connId } =>
          emit reply({
            connId: connId,
            status: "200 OK",
            type: "application/json",
            body: "{\"totalHits\":${totalHits},\"items\":${items.len}}"
          })

        { method: "GET", target: "/items", connId } =>
          emit reply({
            connId: connId,
            status: "200 OK",
            type: "application/json",
            body: "{\"count\":${items.len},\"totalHits\":${totalHits}}"
          })

        { method: "POST", target: "/items", connId, body } => {
          items = items + [body]
          emit reply({
            connId: connId,
            status: "201 Created",
            type: "application/json",
            body: "{\"added\":\"${body}\",\"count\":${items.len},\"totalHits\":${totalHits}}"
          })
        }

        { connId } =>
          emit reply({
            connId: connId,
            status: "404 Not Found",
            type: "text/plain",
            body: "Not Found: ${req.method} ${req.target}\n"
          })
      }
    }
  }
}

// ============================================================================
// 2. NON-BLOCKING OBSERVER: `Metrics` (tapped off `store.reply` via `informs`)
// ============================================================================
machine Metrics {
  var repliesObserved = 0

  state observing {
    on record(res) {
      repliesObserved += 1
    }
  }
}

// ============================================================================
// 3. PER-CONNECTION PROTOCOL: `HttpConn` (1 isolated WASM instance per socket)
// ============================================================================
protocol HttpConn {
  // Unique connection ID injected by the TCP host (`"conn-1"`, `"conn-2"`, ...).
  input connId: str

  accepts connected(peer), data(chunk), reply(res), closed
  emits ask(req), send(bytes), close

  var buf = ""
  var keepAlive = true

  state reading {
    on connected(peer) {
      buf = ""
    }

    // Raw TCP bytes arrive incrementally; `http.tryReadRequest` uses our ABNF grammar (`parse.prefix`).
    on data(chunk) {
      buf = buf + chunk
      match http.tryReadRequest(buf) {
        { status: "needMore" } => { }

        { status: "bad" } => {
          emit send(http.formatResponse("400 Bad Request", "text/plain", "Bad Request\n", false))
          emit close
          -> closed
        }

        { status: "ok", req, rest } => {
          buf = rest
          keepAlive = req.keepAlive

          // Fast path: stateless `/ping` answered directly without messaging `AppStore`.
          if req.method == "GET" && req.target == "/ping" {
            emit send(http.formatResponse("200 OK", "text/plain", "pong\n", keepAlive))
            if !keepAlive {
              emit close
              -> closed
            }
          } else {
            // Stateful route: tag with `connId` and wait non-blockingly for `AppStore`'s reply.
            emit ask({
              connId: connId,
              method: req.method,
              target: req.target,
              body: req.body
            })
            -> awaitingReply
          }
        }
      }
    }

    on reply(res) { postpone }
    on closed -> closed
    after 15s { emit close } -> closed
  }

  state awaitingReply {
    on reply(res) {
      emit send(http.formatResponse(res.status, res.type, res.body, keepAlive))
      if !keepAlive {
        emit close
        -> closed
      } else {
        -> reading
      }
    }

    // Stash any pipelined TCP chunks until we transition back to `reading`.
    on data(chunk) { postpone }
    on connected(peer) { }
    on closed -> closed
    after 5s {
      emit send(http.formatResponse("504 Gateway Timeout", "text/plain", "Timeout\n", false))
      emit close
    } -> closed
  }

  final state closed
}

// ============================================================================
// 4. ACTOR TOPOLOGY (`flow`): wires sockets <-> shared store -> observer
// ============================================================================
flow ActorWebServer {
  store   = AppStore()
  metrics = Metrics()
  conns   = HttpConn()

  conns.ask   feeds   store.ask
  store.reply feeds   conns.reply
  store.reply informs metrics.record
}
