/// Reusable HTTP/1.1 wire codec & RFC 5234 ABNF grammar — zero `\r\n` escapes anywhere!
/// Import with `use ./lib/http`, then call `http.tryReadRequest(buf)` and `http.formatResponse(...)`.

// Declarative RFC 5234 ABNF grammar for an entire HTTP/1.1 header block (request line + headers + blank line).
// `parse.prefix(HttpHead)` returns `{ ok: false, needMore: true }` on partial TCP packets,
// `{ ok: false, needMore: false }` on invalid HTTP, or `{ ok: true, method, target, version, headers, rest }`.
grammar HttpHead : abnf { max_bytes: 8kb } <<<abnf
  http-head   = method SP target SP "HTTP/" version CRLF headers CRLF
  method      = 1*ALPHA
  target      = 1*VCHAR
  version     = DIGIT "." DIGIT
  headers     = *(header-line CRLF)
  header-line = 1*VCHAR *(SP / HTAB / VCHAR)
abnf>>>

// Extracts integer Content-Length from parsed header lines (or 0 if omitted).
fn parseContentLength(headers: str) -> int {
  hit = headers | lines | find(.lower().starts("content-length:"))
  if hit {
    return int(hit.after(":").trim())
  }
  return 0
}

// Incrementally parses one complete HTTP/1.1 request (headers + Content-Length body) from a TCP buffer.
// Returns:
//   - `{ status: "needMore" }`           — partial TCP packet, wait for more bytes
//   - `{ status: "bad" }`                — malformed HTTP request line (send 400)
//   - `{ status: "ok", req, rest }`      — complete request + unconsumed trailing bytes for keep-alive
fn tryReadRequest(buf: str) {
  parsed = buf | parse.prefix(HttpHead)
  if !parsed.ok {
    if parsed.needMore { return { status: "needMore" } }
    return { status: "bad" }
  }
  cl = parseContentLength(parsed.headers)
  if parsed.rest.byteLen < cl {
    return { status: "needMore" }
  }
  body = parsed.rest.slice(0, cl)
  remaining = parsed.rest.slice(cl)
  keepAlive = !parsed.headers.lower().has("connection: close")
  return {
    status: "ok",
    req: {
      method: parsed.method,
      target: parsed.target,
      version: parsed.version,
      body: body,
      keepAlive: keepAlive,
    },
    rest: remaining,
  }
}

// Formats a valid HTTP/1.1 response visually using `<<<$http ... http>>> | crlf(body)`.
// `crlf(body)` converts the header block to CRLF, adds the blank CRLF separator, and appends `body` verbatim.
fn formatResponse(status: str, contentType: str, body: str, keepAlive: bool = true) -> str {
  conn = keepAlive ? "keep-alive" : "close"
  <<<$http
    HTTP/1.1 ${status}
    Content-Type: ${contentType}
    Content-Length: ${body.byteLen}
    Connection: ${conn}
  http>>> | crlf(body)
}
