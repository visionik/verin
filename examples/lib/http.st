/// Reusable HTTP/1.1 wire helpers & RFC 5234 ABNF request-line grammar.

grammar RequestLine : abnf { max_bytes: 4kb } <<<abnf
  request-line = method SP target SP "HTTP/" version
  method       = 1*ALPHA
  target       = 1*VCHAR
  version      = DIGIT "." DIGIT
abnf>>>

fn parseContentLength(headLower: str) -> int {
  if headLower.has("content-length:") {
    return int(headLower.after("content-length:").before("\r\n").trim())
  }
  return 0
}

fn formatHttpResponse(status: str, contentType: str, body: str, keepAlive: bool = true) -> str {
  conn = keepAlive ? "keep-alive" : "close"
  "HTTP/1.1 ${status}\r\nContent-Type: ${contentType}\r\nContent-Length: ${body.byteLen}\r\nConnection: ${conn}\r\n\r\n${body}"
}
