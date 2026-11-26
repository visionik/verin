/// Multi-client Flow-backed TCP HTTP/1.1 Actor Server.
///
/// Imports reusable `fn` helpers + ABNF grammar from `./lib/http`, then wires:
/// - `conns`   (HttpConn): one isolated WASM statechart per TCP socket
/// - `store`   (AppStore): singleton shared durable actor (serialized FIFO mutations, zero races)
/// - `metrics` (Metrics):  non-blocking observer tapped via `informs`
use ./lib/http

machine AppStore {
  var totalHits = 0
  var items = []

  invariant totalHits >= 0

  state ready {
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

machine Metrics {
  var repliesObserved = 0

  state observing {
    on record(res) {
      repliesObserved += 1
    }
  }
}

protocol HttpConn {
  input connId: str

  accept connected(peer), data(chunk), reply(res), closed
  emits ask(req), send(bytes), close

  var buf = ""
  var keepAlive = true

  state reading {
    on connected(peer) {
      buf = ""
    }

    on data(chunk) {
      buf = buf + chunk
      if buf.has("\r\n\r\n") {
        head = buf.before("\r\n\r\n")
        afterHead = buf.after("\r\n\r\n")
        firstLine = head.before("\r\n")
        req = firstLine | parse(RequestLine)

        if !req.ok {
          emit send(http.formatHttpResponse("400 Bad Request", "text/plain", "Bad Request\n", false))
          emit close
          -> closed
        }

        headLower = head.lower()
        cl = http.parseContentLength(headLower)

        if afterHead.byteLen >= cl {
          reqBody = afterHead.slice(0, cl)
          buf = afterHead.slice(cl)
          keepAlive = !headLower.has("connection: close")

          // Fast stateless route handled directly on the connection without touching `store`!
          if req.method == "GET" && req.target == "/ping" {
            emit send(http.formatHttpResponse("200 OK", "text/plain", "pong\n", keepAlive))
            if !keepAlive {
              emit close
              -> closed
            }
          } else {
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

    on reply(res) {
      postpone
    }

    on closed -> closed
    after 15s { emit close } -> closed
  }

  state awaitingReply {
    on reply(res) {
      emit send(http.formatHttpResponse(res.status, res.type, res.body, keepAlive))
      if !keepAlive {
        emit close
        -> closed
      } else {
        -> reading
      }
    }

    on data(chunk) {
      postpone
    }

    on connected(peer) { }
    on closed -> closed
    after 5s {
      emit send(http.formatHttpResponse("504 Gateway Timeout", "text/plain", "Timeout\n", false))
      emit close
    } -> closed
  }

  final state closed
}

flow ActorWebServer {
  store   = AppStore()
  metrics = Metrics()
  conns   = HttpConn()

  conns.ask   feeds   store.ask
  store.reply feeds   conns.reply
  store.reply informs metrics.record
}
