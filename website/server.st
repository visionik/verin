/// Hardened Static HTTP/1.1 Server for statescript.org — written in StateScript itself!
/// Serves `website/dist/` behind Cloudflare (TLS + edge caching) with:
/// - Strict read-only `fs` capability policy (`caps(fs: "ro")`)
/// - Path-traversal defense (rejects `..`, NUL, non-leading-slash paths)
/// - Clean routes (`/`, `/playground`, `/docs`, `/corpus`, `/health`)
/// - Proper MIME types, security headers, and Cloudflare-tuned `Cache-Control`
/// - Formal invariant `requestsServed >= 0` verified by `statescript verify`.
use ../examples/lib/http
use fs

policy serveSite = budget(fuel: 10000000, calls: 200), caps(fs: "ro")

fn isSafePath(p: str): bool {
  if !p.starts("/") { return false }
  if p.has("..") || p.has("\\") || p.has("\0") || p.has("%2e") || p.has("%2E") {
    return false
  }
  return true
}

fn routeToRelFile(rawTarget: str): str {
  // Strip query string
  q = rawTarget.indexOf("?")
  clean = q >= 0 ? rawTarget.slice(0, q) : rawTarget
  if !isSafePath(clean) { return "" }
  return match clean {
    "/"           => "index.html"
    "/index.html" => "index.html"
    "/playground" => "playground.html"
    "/docs"       => "docs.html"
    "/corpus"     => "corpus.html"
    _             => clean.slice(1)
  }
}

fn mimeFor(file: str): str {
  if file.ends(".html") { return "text/html; charset=utf-8" }
  if file.ends(".css")  { return "text/css; charset=utf-8" }
  if file.ends(".js")   { return "application/javascript; charset=utf-8" }
  if file.ends(".json") { return "application/json; charset=utf-8" }
  if file.ends(".svg")  { return "image/svg+xml" }
  if file.ends(".wasm") { return "application/wasm" }
  if file.ends(".txt")  { return "text/plain; charset=utf-8" }
  if file.ends(".xml")  { return "application/xml; charset=utf-8" }
  return "application/octet-stream"
}

fn cacheControlFor(file: str): str {
  if file.ends(".html") || file.ends(".json") {
    return "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400"
  }
  return "public, max-age=86400, s-maxage=604800"
}

fn formatStaticResponse(status: str, contentType: str, cacheControl: str, body: str, keepAlive: bool, isHead: bool): str {
  conn = keepAlive ? "keep-alive" : "close"
  outBody = isHead ? "" : body
  <<<$http
    HTTP/1.1 ${status}
    Content-Type: ${contentType}
    Content-Length: ${body.byteLen}
    Cache-Control: ${cacheControl}
    X-Content-Type-Options: nosniff
    X-Frame-Options: DENY
    Referrer-Policy: strict-origin-when-cross-origin
    X-Powered-By: StateScript-WASM
    Connection: ${conn}
  http>>> | crlf(outBody)
}

protocol SiteHttpServer {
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
          emit send(formatStaticResponse("400 Bad Request", "text/plain; charset=utf-8", "no-store", "400 Bad Request\n", false, false))
          emit close
          -> closed
        }

        { status: "ok", req, rest } => {
          buf = rest
          requestsServed += 1
          isHead = req.method == "HEAD"

          if req.method != "GET" && !isHead {
            emit send(formatStaticResponse("405 Method Not Allowed", "text/plain; charset=utf-8", "no-store", "405 Method Not Allowed\n", req.keepAlive, false))
          } else if req.target == "/health" {
            healthBody = <<<json {"ok":true,"site":"statescript.org","engine":"statescript-wasm","sandbox":"fs:ro"} json>>>
            emit send(formatStaticResponse("200 OK", "application/json; charset=utf-8", "no-store", healthBody, req.keepAlive, isHead))
          } else {
            rel = routeToRelFile(req.target)
            if rel == "" {
              emit send(formatStaticResponse("403 Forbidden", "text/plain; charset=utf-8", "no-store", "403 Forbidden\n", req.keepAlive, isHead))
            } else {
              under serveSite {
                f = try fs.read(rel)
                if f != null && f.text != null {
                  emit send(formatStaticResponse("200 OK", mimeFor(rel), cacheControlFor(rel), f.text, req.keepAlive, isHead))
                } else {
                  notFound = "<!doctype html><html><head><title>404 — StateScript</title></head><body style='font-family:system-ui;padding:4rem;background:#fafaf8;color:#111'><h1>404 — Page Not Found</h1><p><a href='/'>Back to statescript.org</a></p></body></html>"
                  emit send(formatStaticResponse("404 Not Found", "text/html; charset=utf-8", "no-store", notFound, req.keepAlive, isHead))
                }
              }
            }
          }

          if !req.keepAlive {
            emit close
            -> closed
          }
        }
      }
    }

    on closed -> closed
    after 30s { emit close } -> closed
  }

  final state closed
}
