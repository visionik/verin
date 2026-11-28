/// Minimal HTTP/1.1 server written directly in StateScript over raw TCP.
///
/// Uses `examples/lib/http.st` (RFC 5234 ABNF `HttpHead` grammar + `| crlf(body)`)
/// so there are zero `\r\n` escapes anywhere in the server code.
use ./lib/http

protocol TcpHttpServer {
  accepts connected(peer), data(chunk), closed
  emits send(bytes), close

  var buf = ""
  var requestsServed = 0

  invariant requestsServed >= 0

  state reading {
    on connected(peer) {
      buf = ""
    }

    on data(chunk) {
      buf = buf + chunk
      match http.tryReadRequest(buf) {
        { status: "needMore" } => { }

        { status: "bad" } => {
          emit send(http.formatResponse("400 Bad Request", "text/plain", "400 Bad Request\n", false))
          emit close
          -> closed
        }

        { status: "ok", req, rest } => {
          buf = rest
          requestsServed += 1

          resp = match req {
            { method: "GET", target: "/" } => {
              status: "200 OK",
              type: "text/plain",
              body: "Hello from StateScript HTTP/1.1 over raw TCP! (conn req #${requestsServed})\n"
            }
            { method: "GET", target: "/health" } => {
              status: "200 OK",
              type: "application/json",
              body: <<<json {"ok":true,"transport":"raw-tcp","engine":"statescript-wasm"} json>>>
            }
            { method: "POST", target: "/echo" } => {
              status: "200 OK",
              type: "text/plain",
              body: "echo:${req.body}"
            }
            _ => {
              status: "404 Not Found",
              type: "text/plain",
              body: "Not Found: ${req.method} ${req.target}\n"
            }
          }

          emit send(http.formatResponse(resp.status, resp.type, resp.body, req.keepAlive))
          if !req.keepAlive {
            emit close
            -> closed
          }
        }
      }
    }

    on closed -> closed
    after 15s { emit close } -> closed
  }

  final state closed
}
