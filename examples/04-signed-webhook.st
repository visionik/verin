// Sans-I/O signed HTTP/ABNF webhook protocol with constant-time HMAC and postpone
use crypto

protocol SignedWebhook {
  secret hmac_key = host.secret("WEBHOOK_SECRET")

  grammar ReqHead : abnf { max_bytes: 16kb } <<<abnf
    req-head   = method SP path SP "HTTP/1.1" CRLF *header CRLF
    method     = "POST" / "GET"
    path       = "/" *VCHAR
    header     = hdr-name ":" OWS hdr-val CRLF
    hdr-name   = 1*(ALPHA / DIGIT / "-")
    hdr-val    = *VCHAR
  abnf>>>

  accept recv(ReqHead), recv_body(bytes), ready, close
  emits  tx(bytes),     dispatch(path: str, payload: bytes), closed

  var authed = false
  invariant !(in_state(dispatching) && !authed)

  state booting {
    on recv      { postpone }
    on recv_body { postpone }
    on ready     -> awaiting_head
    after 5s     -> closed
  }

  state awaiting_head {
    every 30s { emit tx(b": keepalive\n\n") }
    after 60s -> closed

    on recv(ReqHead { method: "POST", path, header }) -> reading_body(path, header["X-Sig"])
    on recv(_)                                        { emit tx(b"HTTP/1.1 405\r\n\r\n") }
    on close                                          -> closed
    on _                                              -> closed
  }

  state reading_body(path: str, sig: str) {
    after 10s -> closed

    on recv_body(body) {
      expected = crypto.hmac_sha256(hmac_key, body)
      if !crypto.eq(sig, expected) {
        emit tx(b"HTTP/1.1 401 Unauthorized\r\n\r\n")
        -> awaiting_head
      }
      authed = true
      -> dispatching(path, body)
    }
    on close -> closed
    on _     -> closed
  }

  state dispatching(path: str, body: bytes) {
    entry {
      emit dispatch(path, body)
      emit tx(b"HTTP/1.1 202 Accepted\r\n\r\n")
      authed = false
      -> awaiting_head
    }
  }

  final state closed { entry { emit closed } }
}
