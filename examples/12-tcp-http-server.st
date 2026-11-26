/// Minimal HTTP/1.1 server written directly in StateScript over raw TCP.
///
/// Parses raw TCP byte chunks with an RFC 5234 ABNF request-line grammar, handles
/// arbitrary TCP fragmentation, `Content-Length` request bodies, `match` routing,
/// HTTP/1.1 `keep-alive` vs `close`, idle connection timeouts, and formal invariants.
protocol TcpHttpServer {
  grammar RequestLine : abnf { max_bytes: 4kb } <<<abnf
    request-line = method SP target SP "HTTP/" version
    method       = 1*ALPHA
    target       = 1*VCHAR
    version      = DIGIT "." DIGIT
  abnf>>>

  accept connected(peer), data(chunk), closed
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
      if buf.has("\r\n\r\n") {
        head = buf.before("\r\n\r\n")
        afterHead = buf.after("\r\n\r\n")
        firstLine = head.before("\r\n")
        req = firstLine | parse(RequestLine)

        if !req.ok {
          errBody = "400 Bad Request\n"
          emit send("HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain\r\nContent-Length: ${errBody.byteLen}\r\nConnection: close\r\n\r\n${errBody}")
          emit close
          -> closed
        }

        headLower = head.lower()
        contentLen = headLower.has("content-length:") ? int(headLower.after("content-length:").before("\r\n").trim()) : 0

        if afterHead.byteLen >= contentLen {
          reqBody = afterHead.slice(0, contentLen)
          buf = afterHead.slice(contentLen)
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
              body: "echo:${reqBody}"
            }
            _ => {
              status: "404 Not Found",
              type: "text/plain",
              body: "Not Found: ${req.method} ${req.target}\n"
            }
          }

          keepAlive = !headLower.has("connection: close")
          connHeader = keepAlive ? "keep-alive" : "close"
          wire = "HTTP/1.1 ${resp.status}\r\nContent-Type: ${resp.type}\r\nContent-Length: ${resp.body.byteLen}\r\nConnection: ${connHeader}\r\n\r\n${resp.body}"
          emit send(wire)

          if !keepAlive {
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
