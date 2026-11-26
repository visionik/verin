/// Reusable HTTP/1.1 wire helpers & RFC 5234 ABNF request-line grammar.
/// Any file can import this with `use ./lib/http` and call `http.parseContentLength(...)`,
/// `http.formatHttpResponse(...)`, or pipe into `| parse(RequestLine)`.

// Declarative RFC 5234 ABNF grammar compiled at check-time (no regexes, bounded to 4 KB).
// Parses a line like "GET /items HTTP/1.1" into `{ ok: true, method: "GET", target: "/items", version: "1.1" }`.
grammar RequestLine : abnf { max_bytes: 4kb } <<<abnf
  request-line = method SP target SP "HTTP/" version
  method       = 1*ALPHA
  target       = 1*VCHAR
  version      = DIGIT "." DIGIT
abnf>>>

// Pure helper function compiled directly into a native WASM function.
// Extracts the integer Content-Length header from lowercased HTTP headers (or 0 if absent).
fn parseContentLength(headLower: str) -> int {
  if headLower.has("content-length:") {
    // Grab the substring after "content-length:", stop at the end of that header line, trim spaces, convert to int.
    return int(headLower.after("content-length:").before("\r\n").trim())
  }
  return 0
}

// Formats a valid HTTP/1.1 response string with accurate UTF-8 Content-Length (`body.byteLen`).
// `keepAlive` has a default value (`true`), so callers can omit the 4th argument if desired.
// The last expression in a `fn` body is automatically returned (no explicit `return` required).
fn formatHttpResponse(status: str, contentType: str, body: str, keepAlive: bool = true) -> str {
  conn = keepAlive ? "keep-alive" : "close"
  "HTTP/1.1 ${status}\r\nContent-Type: ${contentType}\r\nContent-Length: ${body.byteLen}\r\nConnection: ${conn}\r\n\r\n${body}"
}
