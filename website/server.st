/// Hardened Dual-Protocol HTTP/2 (RFC 9113 h2/h2c) + HTTP/1.1 Static Server for statescript.org!
/// Written 100% in StateScript — serves `website/dist/` behind Cloudflare (TLS/ALPN or Tunnel):
/// - Hierarchical statechart: `SiteHttpServer` auto-detects H2 vs H1 and delegates to `H2Session` / `H1Session`
/// - Declarative `frame H2Frame` native codec + zero-alloc in-place `buf.extend`/`buf.consume`/`buf.clear`
/// - Coalesced outgoing frame batching (1 `emit send` per TCP tick) + RFC 9113 flow-controlled DATA streaming
/// - Strict read-only `fs` capability policy (`caps(fs: "ro")`) + path-traversal defense (`403`)
/// - Cloudflare-tuned `Cache-Control`, security headers, `/health`, and `verifyWasm` invariant proof!
use ../examples/lib/http
use ./lib/http2
use fs

policy serveSite = budget(fuel: 20000000, calls: 200), caps(fs: "ro")

const BAD_PATH_TOKENS = ["..", "\\", "\0", "%2e", "%2E"]
const NOT_FOUND_HTML = <<<404
  <!doctype html>
  <html>
    <head><title>404 — StateScript</title></head>
    <body style="font-family:system-ui;padding:4rem;background:#fafaf8;color:#111">
      <h1>404 — Page Not Found</h1>
      <p><a href="/">Back to statescript.org</a></p>
    </body>
  </html>
404>>>

struct HttpResponse {
  code: str,
  type: str,
  cache: str = "no-store",
  body: str = "",
  isHead: bool = false
}

fn isSafePath(p: str): bool {
  return p.starts("/") && !p.has.any(BAD_PATH_TOKENS)
}

fn routeToRelFile(rawTarget: str): str {
  clean = rawTarget | before("?") | trim
  if !isSafePath(clean) { return "" }
  return match clean {
    "/" | "/index.html" => "index.html"
    "/playground"       => "playground.html"
    "/docs"             => "docs.html"
    "/corpus"           => "corpus.html"
    "/stats"            => "stats.html"
    _                   => clean.slice(1)
  }
}

fn mimeFor(file: str): str {
  return match path.ext(file) {
    ".html" => "text/html; charset=utf-8"
    ".css"  => "text/css; charset=utf-8"
    ".js"   => "application/javascript; charset=utf-8"
    ".json" => "application/json; charset=utf-8"
    ".svg"  => "image/svg+xml"
    ".wasm" => "application/wasm"
    ".txt"  => "text/plain; charset=utf-8"
    ".xml"  => "application/xml; charset=utf-8"
    _       => "application/octet-stream"
  }
}

fn cacheControlFor(file: str): str {
  return match path.ext(file) {
    ".html" => "public, max-age=0, must-revalidate, s-maxage=3600, stale-while-revalidate=86400"
    ".json" => "public, max-age=60, s-maxage=3600, stale-while-revalidate=86400"
    _       => "public, max-age=86400, s-maxage=604800"
  }
}

fn statusLine(code: str): str {
  return match code {
    "200" => "200 OK"
    "400" => "400 Bad Request"
    "403" => "403 Forbidden"
    "404" => "404 Not Found"
    "405" => "405 Method Not Allowed"
    _     => code
  }
}

fn formatH1Response(resp: HttpResponse, keepAlive: bool): str {
  conn = keepAlive ? "keep-alive" : "close"
  outBody = resp.isHead ? "" : resp.body
  <<<$http
    HTTP/1.1 ${statusLine(resp.code)}
    Content-Type: ${resp.type}
    Content-Length: ${resp.body.byteLen}
    Cache-Control: ${resp.cache}
    X-Content-Type-Options: nosniff
    X-Frame-Options: DENY
    Referrer-Policy: strict-origin-when-cross-origin
    X-Powered-By: StateScript-H2
    Connection: ${conn}
  http>>> | crlf(outBody)
}

fn serveFile(rel: str, isHead: bool): HttpResponse {
  out = HttpResponse {
    code: "404",
    type: "text/html; charset=utf-8",
    body: NOT_FOUND_HTML,
    isHead: isHead
  }
  under serveSite {
    f = try fs.read(rel)
    if f != null && f.text != null {
      out = HttpResponse {
        code: "200",
        type: mimeFor(rel),
        cache: cacheControlFor(rel),
        body: f.text,
        isHead: isHead
      }
    }
  }
  return out
}

fn resolveStatic(method: str, target: str, proto: str): HttpResponse {
  return match { method: method, target: target } {
    { method: "GET" | "HEAD", target: "/health" } => HttpResponse {
      code: "200",
      type: "application/json; charset=utf-8",
      body: "{\"ok\":true,\"site\":\"statescript.org\",\"protocol\":\"" + proto + "\",\"engine\":\"statescript-wasm\",\"sandbox\":\"fs:ro\"}",
      isHead: method == "HEAD"
    }
    { method: "GET" | "HEAD", target: "/api/stats" } => {
      body = "{\"ok\":true,\"live\":false,\"protocol\":\"" + proto + "\",\"engine\":\"statescript-wasm\",\"sandbox\":\"fs:ro\"}"
      under serveSite {
        f = try fs.read("api/stats.json")
        if f != null && f.text != null { body = f.text }
      }
      HttpResponse {
        code: "200",
        type: "application/json; charset=utf-8",
        cache: "no-store",
        body: body,
        isHead: method == "HEAD"
      }
    }
    { method: "GET" | "HEAD" } => {
      rel = routeToRelFile(target)
      if rel == "" {
        HttpResponse { code: "403", type: "text/plain; charset=utf-8", body: "403 Forbidden\n", isHead: method == "HEAD" }
      } else {
        serveFile(rel, method == "HEAD")
      }
    }
    _ => HttpResponse {
      code: "405",
      type: "text/plain; charset=utf-8",
      body: "405 Method Not Allowed\n"
    }
  }
}

// Pure HTTP/2 frame-batch processor: parses all complete frames, serves files, drains flow-controlled DATA
// into a single coalesced `out` buffer (1 `emit send` per TCP packet instead of up to 64!).
fn processH2Tick(bufIn: u8[], dynIn: list, connWinIn: int, pendingIn: list, includeServerSettings: bool): record {
  buf = bufIn
  dyn = dynIn
  connWin = connWinIn
  pending = pendingIn
  served = 0
  shouldClose = false
  out = bytes.builder(cap: 1024)

  if includeServerSettings { out.extend(http2.encodeServerSettings()) }

  for _step in 0..128 {
    dec = H2Frame.tryDecode(buf)
    if dec.status != "ok" { break }
    fr = dec.frame
    ft = int(fr.ftype)
    fl = int(fr.flags)
    sid = int(fr.stream_id).band(http2.H2_STREAM_MASK)
    pay = fr.payload
    flen = int(fr.length)

    match ft {
      H2Type.Settings => {
        if !fl.has.bit(http2.H2_FLAG_ACK) { out.extend(http2.encodeSettingsAck()) }
      }
      H2Type.Ping => {
        if !fl.has.bit(http2.H2_FLAG_ACK) && flen == 8 { out.extend(http2.encodePingAck(pay)) }
      }
      H2Type.WindowUpdate => {
        if flen == 4 {
          inc = http2.readWindowInc(pay)
          if sid == 0 {
            connWin += inc
          } else {
            pending = pending | map(st => int(st.sid) == sid ? { ...st, win: int(st.win) + inc } : st)
          }
        }
      }
      H2Type.Data => {
        if flen > 0 {
          out.extend(http2.encodeWindowUpdate(0, flen))
          if sid > 0 { out.extend(http2.encodeWindowUpdate(sid, flen)) }
        }
      }
      H2Type.Headers => {
        hdrs = http2.decodeHeadersPayload(pay, fl, dyn)
        dyn = hdrs.dyn
        served += 1
        resp = resolveStatic(hdrs.method, hdrs.path, "h2")
        bodyBytes = bytes(resp.body)
        out.extend(http2.encodeHeadersFrame(sid, resp.code, resp.type, resp.cache, bodyBytes.len, resp.isHead))
        if !resp.isHead && bodyBytes.len > 0 {
          pending = [...pending, { sid: sid, bodyBytes: bodyBytes, off: 0, total: bodyBytes.len, win: http2.H2_INIT_WIN }]
        }
      }
      H2Type.GoAway => {
        buf = buf.clear()
        pending = []
        shouldClose = true
        break
      }
      _ => { }
    }
    buf = buf.consume(int(dec.consumed))
  }

  if !shouldClose && pending.len > 0 && connWin > 0 {
    dr = http2.drainStreams(pending, connWin, out)
    pending = dr.pending
    connWin = int(dr.connSendWin)
  }

  return { out: out.bytes(), buf: buf, dyn: dyn, connWin: connWin, pending: pending, served: served, closed: shouldClose }
}

// Pure HTTP/1.1 request processor
fn processH1Tick(h1In: str): record {
  return match http.tryReadRequest(h1In) {
    { status: "needMore" } => { out: "", rest: h1In, served: 0, close: false }
    { status: "bad" } => {
      out: HttpResponse { code: "400", type: "text/plain; charset=utf-8", body: "400 Bad Request\n" } | formatH1Response(false),
      rest: "",
      served: 0,
      close: true,
    }
    { status: "ok", req, rest } => {
      out: resolveStatic(req.method, req.target, "http/1.1") | formatH1Response(req.keepAlive),
      rest: rest,
      served: 1,
      close: !req.keepAlive,
    }
  }
}

/// Sub-state machine owning RFC 9113 HTTP/2 connection state (HPACK dynamic table + flow-control streams).
machine H2Session {
  input initialBuf
  accepts connected(peer), data(chunk), closed
  emits send(bytes), close

  var buf = u8[](cap: 256)
  var dynTable = []
  var connSendWin = http2.H2_INIT_WIN
  var pendingStreams = []
  var served = 0

  state active {
    entry {
      buf = buf.extend(initialBuf)
      tick = processH2Tick(buf, dynTable, connSendWin, pendingStreams, true)
      buf = tick.buf
      dynTable = tick.dyn
      connSendWin = int(tick.connWin)
      pendingStreams = tick.pending
      served += int(tick.served)
      if tick.out.len > 0 { emit send(tick.out) }
      if tick.closed {
        emit close
        -> done(served)
      }
    }

    on connected(peer) { }
    on data(chunk) {
      buf = buf.extend(chunk)
      tick = processH2Tick(buf, dynTable, connSendWin, pendingStreams, false)
      buf = tick.buf
      dynTable = tick.dyn
      connSendWin = int(tick.connWin)
      pendingStreams = tick.pending
      served += int(tick.served)
      if tick.out.len > 0 { emit send(tick.out) }
      if tick.closed {
        emit close
        -> done(served)
      }
    }

    on closed -> done(served)
    after 60s { emit close } -> done(served)
  }

  final state done(total)
}

/// Sub-state machine owning HTTP/1.1 keep-alive framing state.
machine H1Session {
  input initialText
  accepts connected(peer), data(chunk), closed
  emits send(bytes), close

  var h1Buf = ""
  var served = 0

  state active {
    entry {
      h1Buf = initialText
      res = processH1Tick(h1Buf)
      h1Buf = res.rest
      served += int(res.served)
      if res.out != "" { emit send(res.out) }
      if res.close {
        emit close
        -> done(served)
      }
    }

    on connected(peer) { }
    on data(chunk) {
      h1Buf = h1Buf + chunk.str()
      res = processH1Tick(h1Buf)
      h1Buf = res.rest
      served += int(res.served)
      if res.out != "" { emit send(res.out) }
      if res.close {
        emit close
        -> done(served)
      }
    }

    on closed -> done(served)
    after 30s { emit close } -> done(served)
  }

  final state done(total)
}

/// Top-level protocol router: detects HTTP/2 vs HTTP/1.1 on first bytes, then runs the dedicated sub-machine.
protocol SiteHttpServer {
  accepts connected(peer), data(chunk), closed
  emits send(bytes), close

  var rawBuf = u8[](cap: 0)
  var requestsServed = 0

  invariant requestsServed >= 0

  state detecting {
    on connected(peer) { rawBuf = u8[](cap: 256) }

    on data(chunk) {
      rawBuf = rawBuf.extend(chunk)
      if http2.hasFullPreface(rawBuf) {
        rawBuf = rawBuf.consume(http2.H2_PREFACE.len)
        -> h2
      } else if !http2.isPrefacePrefix(rawBuf) {
        -> h1
      }
    }

    on closed -> closed
    after 30s { emit close } -> closed
  }

  state h2 {
    run H2Session(rawBuf) {
      on done(served) { requestsServed += int(served) } -> closed
    }
  }

  state h1 {
    run H1Session(rawBuf.str()) {
      on done(served) { requestsServed += int(served) } -> closed
    }
  }

  final state closed
}
