// Runnable Sans-I/O protocol with binary `frame`, RFC 5234 `abnf`, `postpone`, `crypto.eq`, and `invariant`
use crypto

protocol MiniSession {
  secret shared_key = host.secret("SESSION_KEY")

  frame Packet {
    version: u4,
    kind: u4,
    seq: u16be,
    len: u16be,
    body: bytes[len],
  }

  grammar HelloLine : abnf { max_bytes: 1kb } <<<abnf
    hello-line = "HELLO/" 1*DIGIT SP 1*ALPHA
  abnf>>>

  accept hello(line, sig), send_data(payload), close
  emits  tx(msg), delivered(payload), closed(reason)

  var authed = false
  var delivered_count = 0

  invariant !(in_state(open) && !authed)

  state handshake {
    on hello(line, sig) {
      expected = crypto.hmac_sha256(shared_key, line)
      parsed = line | parse(HelloLine)
      if parsed.ok && crypto.eq(sig, expected) {
        authed = true
        emit tx("OK/1")
        -> open
      }
      emit tx("ERR/AUTH")
      -> closed("auth_failed")
    }
    on send_data { postpone }
    on close     -> closed("client_closed")
    after 5s     -> closed("handshake_timeout")
  }

  state open {
    every 30s { emit tx("PING") }
    on hello(line, sig) { emit tx("ERR/ALREADY_OPEN") }
    on send_data(payload) {
      delivered_count += 1
      emit delivered(payload)
    }
    on close -> closed("clean")
  }

  final state closed(reason) {
    entry { emit closed(reason) }
  }
}
