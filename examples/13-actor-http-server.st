/// Multi-client Flow-backed TCP HTTP/1.1 Actor Server.
///
/// Big picture: this single file compiles into 3 isolated `.wasm` actors wired by `flow ActorWebServer`:
///   1. `HttpConn` (per-TCP-socket protocol) — parses raw TCP bytes into HTTP/1.1 requests & writes responses.
///   2. `AppStore` (singleton shared actor)  — owns global state (`totalHits`, `items`) with serialized FIFO access.
///   3. `Metrics`  (singleton observer)      — counts replies via a non-blocking `informs` tap.

// Import reusable `fn` helpers + `RequestLine` ABNF grammar from `./lib/http.st`.
// Functions are available both as `http.formatHttpResponse(...)` and directly as `formatHttpResponse(...)`.
use ./lib/http

// ============================================================================
// 1. SHARED ACTOR: `AppStore` (1 singleton instance shared by all TCP clients)
// ============================================================================
machine AppStore {
  // `var` at machine scope is DURABLE state: it persists across events and can be saved
  // to disk with `--snapshot store.json` so restarts keep `totalHits` and `items`.
  var totalHits = 0
  var items = []

  // Safety invariant compiled directly into WASM (`check_invariants()`).
  // Verified after EVERY event step (and checked exhaustively by `statescript verify`).
  invariant totalHits >= 0

  state ready {
    // Messages arrive one-at-a-time from the `conns.ask feeds store.ask` FIFO queue:
    // no locks, no mutexes, and zero race conditions even with 100 concurrent sockets.
    on ask(req) {
      totalHits += 1

      // Structural `match` destructures the incoming record `{ method, target, connId, body }`.
      // Note `connId` — it tags which TCP socket sent this request so the reply routes back to it!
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
          // Append the new item to durable `items` list and reply 201 Created.
          items = items + [body]
          emit reply({
            connId: connId,
            status: "201 Created",
            type: "application/json",
            body: "{\"added\":\"${body}\",\"count\":${items.len},\"totalHits\":${totalHits}}"
          })
        }

        // Catch-all arm: matches any request record that has a `connId`.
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
  // Immutable startup parameter injected automatically by the TCP host (`"conn-1"`, `"conn-2"`, ...).
  input connId: str

  // Protocol contract:
  // - `accept` declares EVERY event this protocol can receive (the compiler checks exhaustiveness!).
  // - `emits` declares outbound actions: `send` & `close` drive the TCP socket; `ask` goes to `store`.
  accept connected(peer), data(chunk), reply(res), closed
  emits ask(req), send(bytes), close

  // Per-socket durable state: completely isolated from every other connected client!
  var buf = ""
  var keepAlive = true

  // Initial state (first declared state): waiting for a complete HTTP/1.1 request from the socket.
  state reading {
    on connected(peer) {
      buf = ""
    }

    // Fired whenever raw TCP bytes arrive (could be 1 byte at a time or multiple packets at once).
    on data(chunk) {
      buf = buf + chunk

      // Wait until the full HTTP header block (terminated by blank line `\r\n\r\n`) has arrived.
      if buf.has("\r\n\r\n") {
        // Ephemeral block-local variables (no `var` keyword) — dropped as soon as this handler finishes.
        head = buf.before("\r\n\r\n")
        afterHead = buf.after("\r\n\r\n")
        firstLine = head.before("\r\n")

        // Pipe the first line through the RFC 5234 ABNF grammar imported from `./lib/http.st`.
        req = firstLine | parse(RequestLine)

        // Malformed HTTP request line -> immediately return 400 and close the socket.
        if !req.ok {
          emit send(http.formatHttpResponse("400 Bad Request", "text/plain", "Bad Request\n", false))
          emit close
          -> closed
        }

        headLower = head.lower()
        cl = http.parseContentLength(headLower)

        // Wait until the full POST body (`cl` bytes) has also arrived before handling the request.
        if afterHead.byteLen >= cl {
          reqBody = afterHead.slice(0, cl)
          // Keep any leftover bytes in `buf` for the next keep-alive/pipelined request on this socket!
          buf = afterHead.slice(cl)
          keepAlive = !headLower.has("connection: close")

          // Fast path: stateless `/ping` is answered directly here without messaging `AppStore`.
          if req.method == "GET" && req.target == "/ping" {
            emit send(http.formatHttpResponse("200 OK", "text/plain", "pong\n", keepAlive))
            if !keepAlive {
              emit close
              -> closed
            }
          } else {
            // Stateful route: send an `ask` message to `AppStore` tagged with our `connId`,
            // then transition to `awaitingReply` while the socket stays non-blocking.
            emit ask({
              connId: connId,
              method: req.method,
              target: req.target,
              body: reqBody
            })
            -> awaitingReply
          }
        }
      }
    }

    // Exhaustiveness handler: if an unexpected `reply` arrives while `reading`, stash it for later.
    on reply(res) {
      postpone
    }

    on closed -> closed

    // Idle connection timeout: if no bytes arrive for 15s, close the socket cleanly.
    // Automatically cancelled/reset whenever the connection transitions or receives data!
    after 15s { emit close } -> closed
  }

  // Waiting for `AppStore` to send back a `reply` for our in-flight request.
  state awaitingReply {
    on reply(res) {
      // Format the raw HTTP/1.1 response wire bytes and write them to our TCP socket.
      emit send(http.formatHttpResponse(res.status, res.type, res.body, keepAlive))
      if !keepAlive {
        emit close
        -> closed
      } else {
        // Persistent HTTP/1.1 keep-alive: loop back to `reading` for the next request on this socket!
        -> reading
      }
    }

    // If the client pipelines another TCP chunk before `AppStore` replies, `postpone` stashes it
    // in a FIFO buffer and replays it automatically the moment we transition back to `reading`!
    on data(chunk) {
      postpone
    }

    on connected(peer) { }
    on closed -> closed

    // Guard against a stalled backend actor: fail fast with 504 after 5 seconds.
    after 5s {
      emit send(http.formatHttpResponse("504 Gateway Timeout", "text/plain", "Timeout\n", false))
      emit close
    } -> closed
  }

  // Terminal state: the TCP host automatically cleans up timers and closes the socket.
  final state closed
}

// ============================================================================
// 4. ACTOR TOPOLOGY (`flow`): wires sockets <-> shared store -> observer
// ============================================================================
flow ActorWebServer {
  // Singleton actors (booted once at server startup; persisted if `--snapshot store.json` is passed)
  store   = AppStore()
  metrics = Metrics()

  // Per-connection TCP protocol pool (host automatically spawns 1 isolated instance per TCP socket)
  conns   = HttpConn()

  // Semantic edges:
  // - `feeds`   : bounded FIFO delivery (`conns.ask` -> `store.ask`, and `store.reply` -> matching `connId` socket)
  // - `informs` : non-blocking observer tap (statically guaranteed never to backpressure `store`)
  conns.ask   feeds   store.ask
  store.reply feeds   conns.reply
  store.reply informs metrics.record
}
