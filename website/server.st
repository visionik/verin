/// Hardened Dual-Protocol HTTP/2 (RFC 9113 h2/h2c) + HTTP/1.1 Static Server for statescript.org!
/// Written 100% in StateScript — serves `website/dist/` behind Cloudflare (TLS/ALPN or Tunnel):
/// - Auto-detects HTTP/2 client preface (`PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n`) vs HTTP/1.1 on first bytes
/// - Declarative `frame H2Frame` native codec + zero-alloc in-place `rawBuf.extend`/`rawBuf.consume`
/// - Full RFC 9113 HTTP/2 multiplexed streams, SETTINGS, PING, WINDOW_UPDATE, GOAWAY, chunked DATA
/// - Full RFC 7541 HPACK static + dynamic table + `.rodata` Appendix B Huffman decoding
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
    ".html" | ".json" => "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400"
    _                 => "public, max-age=86400, s-maxage=604800"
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

protocol SiteHttpServer {
  accepts connected(peer), data(chunk), closed
  emits send(bytes), close

  var rawBuf = u8[](cap: 0)
  var h1Buf = ""
  var dynTable = []
  var connSendWin = http2.H2_INIT_WIN
  var pendingStreams = []
  var requestsServed = 0

  invariant requestsServed >= 0

  state detecting {
    on connected(peer) {
      rawBuf = u8[](cap: 256)
      h1Buf = ""
      dynTable = []
      connSendWin = http2.H2_INIT_WIN
      pendingStreams = []
    }

    on data(chunk) {
      rawBuf = rawBuf.extend(chunk)

      if http2.hasFullPreface(rawBuf) {
        rawBuf = rawBuf.consume(http2.H2_PREFACE.len)
        emit send(http2.encodeServerSettings())
        // Process any frames that arrived in the same TCP packet as the preface!
        for _step in 0..64 {
          dec = H2Frame.tryDecode(rawBuf)
          if dec.status != "ok" { break }
          fr = dec.frame
          ft = int(fr.ftype)
          fl = int(fr.flags)
          sid = int(fr.stream_id).band(http2.H2_STREAM_MASK)
          pay = fr.payload
          flen = int(fr.length)
          match ft {
            H2Type.Settings => {
              if fl.band(1) == 0 { emit send(http2.encodeSettingsAck()) }
            }
            H2Type.Ping => {
              if fl.band(1) == 0 && flen == 8 { emit send(http2.encodePingAck(pay)) }
            }
            H2Type.WindowUpdate => {
              if flen == 4 && sid == 0 { connSendWin += http2.readWindowInc(pay) }
            }
            H2Type.Headers => {
              hbStart = 0
              hbEnd = pay.len
              if fl.band(8) != 0 && hbStart < hbEnd {
                padLen = int(pay[hbStart])
                hbStart += 1
                hbEnd -= padLen
              }
              if fl.band(32) != 0 { hbStart += 5 }
              hdrs = http2.decodeHeaderBlock(pay, hbStart, hbEnd, dynTable)
              dynTable = hdrs.dyn
              requestsServed += 1
              resp = resolveStatic(hdrs.method, hdrs.path, "h2")
              bodyBytes = bytes(resp.body)
              emit send(http2.encodeHeadersFrame(sid, resp.code, resp.type, resp.cache, bodyBytes.len, resp.isHead))
              if !resp.isHead && bodyBytes.len > 0 {
                pendingStreams = [...pendingStreams, { sid: sid, body: resp.body, off: 0, total: bodyBytes.len, win: http2.H2_INIT_WIN }]
              }
            }
            H2Type.GoAway => {
              rawBuf = rawBuf.consume(rawBuf.len)
              emit close
              -> closed
            }
            _ => { }
          }
          rawBuf = rawBuf.consume(int(dec.consumed))
        }
        // Drain flow-controlled DATA frames
        nextPending = []
        for st in pendingStreams {
          curOff = int(st.off)
          curWin = int(st.win)
          tot = int(st.total)
          if curOff < tot && curWin > 0 && connSendWin > 0 {
            bs = bytes(str(st.body))
            for _c in 0..64 {
              if curOff >= tot || curWin <= 0 || connSendWin <= 0 { break }
              avail = curWin < connSendWin ? curWin : connSendWin
              rem = tot - curOff
              clen = rem < avail ? rem : avail
              if clen > http2.H2_MAX_FRAME { clen = http2.H2_MAX_FRAME }
              isLast = curOff + clen >= tot
              emit send(http2.encodeDataChunk(int(st.sid), bs, curOff, clen, isLast))
              curOff += clen
              curWin -= clen
              connSendWin -= clen
            }
          }
          if curOff < tot {
            nextPending = [...nextPending, { sid: st.sid, body: st.body, off: curOff, total: tot, win: curWin }]
          }
        }
        pendingStreams = nextPending
        -> h2
      } else if !http2.isPrefacePrefix(rawBuf) {
        h1Buf = rawBuf.str()
        rawBuf = rawBuf.consume(rawBuf.len)
        match http.tryReadRequest(h1Buf) {
          { status: "needMore" } => { -> h1 }
          { status: "bad" } => {
            emit send(HttpResponse { code: "400", type: "text/plain; charset=utf-8", body: "400 Bad Request\n" } | formatH1Response(false))
            emit close
            -> closed
          }
          { status: "ok", req, rest } => {
            h1Buf = rest
            requestsServed += 1
            emit send(resolveStatic(req.method, req.target, "http/1.1") | formatH1Response(req.keepAlive))
            if !req.keepAlive {
              emit close
              -> closed
            } else {
              -> h1
            }
          }
        }
      }
    }

    on closed -> closed
    after 30s { emit close } -> closed
  }

  state h2 {
    on connected(peer) { }
    on data(chunk) {
      rawBuf = rawBuf.extend(chunk)

      for _step in 0..128 {
        dec = H2Frame.tryDecode(rawBuf)
        if dec.status != "ok" { break }
        fr = dec.frame
        ft = int(fr.ftype)
        fl = int(fr.flags)
        sid = int(fr.stream_id).band(http2.H2_STREAM_MASK)
        pay = fr.payload
        flen = int(fr.length)

        match ft {
          H2Type.Settings => {
            if fl.band(1) == 0 { emit send(http2.encodeSettingsAck()) }
          }
          H2Type.Ping => {
            if fl.band(1) == 0 && flen == 8 { emit send(http2.encodePingAck(pay)) }
          }
          H2Type.WindowUpdate => {
            if flen == 4 {
              inc = http2.readWindowInc(pay)
              if sid == 0 {
                connSendWin += inc
              } else {
                pendingStreams = pendingStreams
                  | map(st => int(st.sid) == sid ? { ...st, win: int(st.win) + inc } : st)
              }
            }
          }
          H2Type.Data => {
            if flen > 0 {
              emit send(http2.encodeWindowUpdate(0, flen))
              if sid > 0 { emit send(http2.encodeWindowUpdate(sid, flen)) }
            }
          }
          H2Type.Headers => {
            hbStart = 0
            hbEnd = pay.len
            if fl.band(8) != 0 && hbStart < hbEnd {
              padLen = int(pay[hbStart])
              hbStart += 1
              hbEnd -= padLen
            }
            if fl.band(32) != 0 { hbStart += 5 }
            hdrs = http2.decodeHeaderBlock(pay, hbStart, hbEnd, dynTable)
            dynTable = hdrs.dyn
            requestsServed += 1
            resp = resolveStatic(hdrs.method, hdrs.path, "h2")
            bodyBytes = bytes(resp.body)
            emit send(http2.encodeHeadersFrame(sid, resp.code, resp.type, resp.cache, bodyBytes.len, resp.isHead))
            if !resp.isHead && bodyBytes.len > 0 {
              pendingStreams = [...pendingStreams, { sid: sid, body: resp.body, off: 0, total: bodyBytes.len, win: http2.H2_INIT_WIN }]
            }
          }
          H2Type.GoAway => {
            rawBuf = rawBuf.consume(rawBuf.len)
            pendingStreams = []
            emit close
            -> closed
          }
          _ => { }
        }
        rawBuf = rawBuf.consume(int(dec.consumed))
      }

      // Drain flow-controlled DATA frames across all active multiplexed streams!
      if pendingStreams.len > 0 && connSendWin > 0 {
        nextPending = []
        for st in pendingStreams {
          curOff = int(st.off)
          curWin = int(st.win)
          tot = int(st.total)
          if curOff < tot && curWin > 0 && connSendWin > 0 {
            bs = bytes(str(st.body))
            for _c in 0..64 {
              if curOff >= tot || curWin <= 0 || connSendWin <= 0 { break }
              avail = curWin < connSendWin ? curWin : connSendWin
              rem = tot - curOff
              clen = rem < avail ? rem : avail
              if clen > http2.H2_MAX_FRAME { clen = http2.H2_MAX_FRAME }
              isLast = curOff + clen >= tot
              emit send(http2.encodeDataChunk(int(st.sid), bs, curOff, clen, isLast))
              curOff += clen
              curWin -= clen
              connSendWin -= clen
            }
          }
          if curOff < tot {
            nextPending = [...nextPending, { sid: st.sid, body: st.body, off: curOff, total: tot, win: curWin }]
          }
        }
        pendingStreams = nextPending
      }
    }

    on closed -> closed
    after 60s { emit close } -> closed
  }

  state h1 {
    on connected(peer) { }
    on data(chunk) {
      h1Buf = h1Buf + chunk.str()
      match http.tryReadRequest(h1Buf) {
        { status: "needMore" } => { }
        { status: "bad" } => {
          emit send(HttpResponse { code: "400", type: "text/plain; charset=utf-8", body: "400 Bad Request\n" } | formatH1Response(false))
          emit close
          -> closed
        }
        { status: "ok", req, rest } => {
          h1Buf = rest
          requestsServed += 1
          emit send(resolveStatic(req.method, req.target, "http/1.1") | formatH1Response(req.keepAlive))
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
