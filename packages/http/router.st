/// Zero-\r\n HTTP/1.1 response builders and route matching helpers.
/// Import with `use http/router`.

fn response(status: str, contentType: str, body: str, keepAlive: bool = true): str {
  conn = keepAlive ? "keep-alive" : "close"
  <<<$http
    HTTP/1.1 ${status}
    Content-Type: ${contentType}
    Content-Length: ${body.byteLen}
    Connection: ${conn}
  http>>> | crlf(body)
}

fn jsonOk(data, keepAlive: bool = true): str = response("200 OK", "application/json", json.encode(data), keepAlive)

fn jsonCreated(data, keepAlive: bool = true): str = response("201 Created", "application/json", json.encode(data), keepAlive)

fn textOk(body: str, keepAlive: bool = true): str = response("200 OK", "text/plain; charset=utf-8", body, keepAlive)

fn badRequest(msg: str = "Bad Request\n"): str = response("400 Bad Request", "text/plain", msg, false)

fn notFound(msg: str = "Not Found\n", keepAlive: bool = true): str = response("404 Not Found", "text/plain", msg, keepAlive)

fn matchPrefix(target: str, prefix: str): bool = target.starts(prefix)

fn pathParam(target: str, prefix: str): str {
  if target.starts(prefix) {
    rest = target.after(prefix)
    if rest.has("/") { return rest.before("/") }
    return rest
  }
  return ""
}
