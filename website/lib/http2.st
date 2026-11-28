/// Pure StateScript RFC 9113 HTTP/2 Binary Framing & RFC 7541 HPACK Codec.
/// - Compile-time `.rodata` `const` tables (zero per-call allocation / zero runtime hex decode)
/// - Declarative `frame H2Frame` with synthesized native `H2Frame.encode` / `H2Frame.tryDecode`
///   and automatic RFC ASCII wire diagram generation (`statescript doc`)
/// - Nominal `enum H2Type: u8` frame registry + `struct H2Header`
/// - Complete RFC 7541 Appendix B canonical Huffman decoder (all 256 symbols) + Static/Dynamic tables
/// - Coalesced RFC 9113 flow-controlled `drainStreams` batching into a single `bytes.builder()`

const H2_PREFACE = bytes("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n")
const H2_INIT_WIN = 65535
const H2_MAX_FRAME = 16384
const H2_STREAM_MASK = 0x7fffffff

// RFC 9113 frame flag bitmasks
const H2_FLAG_END_STREAM = 1
const H2_FLAG_ACK = 1
const H2_FLAG_END_HEADERS = 4
const H2_FLAG_PADDED = 8
const H2_FLAG_PRIORITY = 32

// RFC 7541 Appendix B canonical Huffman tables — decoded at compile time into immutable `.rodata`!
const HUFF_COUNTS = bytes.hex.decode(<<<hex
  00000000000a1a20060005030206020300000003080d1a1d0c040f131d0003
hex>>>)
const HUFF_SYMS = bytes.hex.decode(<<<hex
  303132616365696f737420252d2e2f333435363738393d415f62646667686c6d
  6e7072753a42434445464748494a4b4c4d4e4f5051525354555657596a6b7176
  7778797a262a2c3b585a212228293f272b7c233e0024405b5d7e5e7d3c607b5c
  c3d0808283a2b8c2e0e299a1a7acb0b1b3d1d8d9e3e5e68184858688929a9ca0
  a3a4a9aaadb2b5b9babbbdbec4c6e4e8e90187898a8b8c8d8f93959697989b9d
  9ea5a6a8aeafb4b6b7bcbfc5e7ef098e9091949fabced7e1ecedc7cfeaebc0c1
  c8c9cacdd2d5dadbeef0f2f3ffcbccd3d4d6dddedff1f4f5f6f7f8fafbfcfdfe
  020304050607080b0c0e0f1011121314151718191a1b1c1d1e1f7fdcf90a0d16
hex>>>)

/// RFC 9113 Section 6 — HTTP/2 Frame Type Registry
enum H2Type: u8 {
  Data = 0,
  Headers = 1,
  Priority = 2,
  RstStream = 3,
  Settings = 4,
  PushPromise = 5,
  Ping = 6,
  GoAway = 7,
  WindowUpdate = 8
}

/// RFC 9113 Section 4.1 — HTTP/2 Binary Frame Wire Layout
frame H2Frame {
  length: u24be,
  ftype: u8,
  flags: u8,
  stream_id: u32be,
  payload: bytes[length],
}

struct H2Header {
  name: str,
  value: str
}

fn isPrefacePrefix(buf: u8[]): bool {
  return buf.len >= H2_PREFACE.len ? buf.starts(H2_PREFACE) : H2_PREFACE.starts(buf)
}

fn hasFullPreface(buf: u8[]): bool {
  return buf.starts(H2_PREFACE)
}

// RFC 7541 Appendix B canonical Huffman decoder (all 256 byte values, exact Kraft sum 2^30)
fn decodeHuffman(buf: u8[], start: int, slen: int): str {
  sb = str.builder(cap: slen * 2)
  code = 0
  first = 0
  idx = 0
  clen = 0
  for i in 0..slen {
    b = int(buf[start + i])
    for step in 0..8 {
      shift = 7 - step
      bit = b.shr(shift).band(1)
      code = code.shl(1).bor(bit)
      clen += 1
      if clen <= 30 {
        cnt = int(HUFF_COUNTS[clen])
        if code - first < cnt {
          sb.push.byte(int(HUFF_SYMS[idx + (code - first)]))
          code = 0
          first = 0
          idx = 0
          clen = 0
        } else {
          idx += cnt
          first = (first + cnt).shl(1)
        }
      }
    }
  }
  return sb.str()
}

fn readHpackInt(buf: u8[], pos: int, end: int, prefixBits: int): record {
  if pos >= end { return { ok: false, val: 0, next: pos } }
  mask = (1).shl(prefixBits) - 1
  val = int(buf[pos]).band(mask)
  p = pos + 1
  if val < mask { return { ok: true, val: val, next: p } }
  m = 0
  for _k in 0..6 {
    if p >= end { return { ok: false, val: 0, next: p } }
    b = int(buf[p])
    p += 1
    val += b.band(127).shl(m)
    if b < 128 { return { ok: true, val: val, next: p } }
    m += 7
  }
  return { ok: false, val: 0, next: p }
}

fn readHpackStr(buf: u8[], pos: int, end: int): record {
  if pos >= end { return { ok: false, val: "", next: pos } }
  huff = int(buf[pos]).has.bit(128)
  ir = readHpackInt(buf, pos, end, 7)
  if !ir.ok { return { ok: false, val: "", next: pos } }
  slen = int(ir.val)
  sStart = int(ir.next)
  if sStart + slen > end { return { ok: false, val: "", next: end } }
  val = if huff { decodeHuffman(buf, sStart, slen) } else { buf.slice(sStart, sStart + slen).str() }
  return { ok: true, val: val, next: sStart + slen }
}

// RFC 7541 Appendix A Static Table (entries 1..61)
fn staticEntry(idx: int): H2Header {
  return match idx {
    1  => H2Header { name: ":authority", value: "" }
    2  => H2Header { name: ":method", value: "GET" }
    3  => H2Header { name: ":method", value: "POST" }
    4  => H2Header { name: ":path", value: "/" }
    5  => H2Header { name: ":path", value: "/index.html" }
    6  => H2Header { name: ":scheme", value: "http" }
    7  => H2Header { name: ":scheme", value: "https" }
    8  => H2Header { name: ":status", value: "200" }
    9  => H2Header { name: ":status", value: "204" }
    10 => H2Header { name: ":status", value: "206" }
    11 => H2Header { name: ":status", value: "304" }
    12 => H2Header { name: ":status", value: "400" }
    13 => H2Header { name: ":status", value: "404" }
    14 => H2Header { name: ":status", value: "500" }
    15 => H2Header { name: "accept-charset", value: "" }
    16 => H2Header { name: "accept-encoding", value: "gzip, deflate" }
    17 => H2Header { name: "accept-language", value: "" }
    18 => H2Header { name: "accept-ranges", value: "" }
    19 => H2Header { name: "accept", value: "" }
    20 => H2Header { name: "access-control-allow-origin", value: "" }
    21 => H2Header { name: "age", value: "" }
    22 => H2Header { name: "allow", value: "" }
    23 => H2Header { name: "authorization", value: "" }
    24 => H2Header { name: "cache-control", value: "" }
    25 => H2Header { name: "content-disposition", value: "" }
    26 => H2Header { name: "content-encoding", value: "" }
    27 => H2Header { name: "content-language", value: "" }
    28 => H2Header { name: "content-length", value: "" }
    29 => H2Header { name: "content-location", value: "" }
    30 => H2Header { name: "content-range", value: "" }
    31 => H2Header { name: "content-type", value: "" }
    32 => H2Header { name: "cookie", value: "" }
    33 => H2Header { name: "date", value: "" }
    34 => H2Header { name: "etag", value: "" }
    35 => H2Header { name: "expect", value: "" }
    36 => H2Header { name: "expires", value: "" }
    37 => H2Header { name: "from", value: "" }
    38 => H2Header { name: "host", value: "" }
    39 => H2Header { name: "if-match", value: "" }
    40 => H2Header { name: "if-modified-since", value: "" }
    41 => H2Header { name: "if-none-match", value: "" }
    42 => H2Header { name: "if-range", value: "" }
    43 => H2Header { name: "if-unmodified-since", value: "" }
    44 => H2Header { name: "last-modified", value: "" }
    45 => H2Header { name: "link", value: "" }
    46 => H2Header { name: "location", value: "" }
    47 => H2Header { name: "max-forwards", value: "" }
    48 => H2Header { name: "proxy-authenticate", value: "" }
    49 => H2Header { name: "proxy-authorization", value: "" }
    50 => H2Header { name: "range", value: "" }
    51 => H2Header { name: "referer", value: "" }
    52 => H2Header { name: "refresh", value: "" }
    53 => H2Header { name: "retry-after", value: "" }
    54 => H2Header { name: "server", value: "" }
    55 => H2Header { name: "set-cookie", value: "" }
    56 => H2Header { name: "strict-transport-security", value: "" }
    57 => H2Header { name: "transfer-encoding", value: "" }
    58 => H2Header { name: "user-agent", value: "" }
    59 => H2Header { name: "vary", value: "" }
    60 => H2Header { name: "via", value: "" }
    61 => H2Header { name: "www-authenticate", value: "" }
    _  => H2Header { name: "", value: "" }
  }
}

fn lookupHpack(idx: int, dyn: list): H2Header {
  if idx >= 1 && idx <= 61 { return staticEntry(idx) }
  di = idx - 62
  if di >= 0 && di < dyn.len { return dyn[di] }
  return H2Header { name: "", value: "" }
}

// Decodes an HPACK header block fragment, updating dynamic table & extracting `:method` and `:path`.
fn decodeHeaderBlock(buf: u8[], start: int, end: int, dynIn: list): record {
  pos = start
  method = "GET"
  reqPath = "/"
  dyn = dynIn
  for _step in 0..256 {
    if pos >= end { break }
    b = int(buf[pos])
    if b.has.bit(128) {
      // Indexed Header Field (1xxxxxxx)
      ir = readHpackInt(buf, pos, end, 7)
      if !ir.ok { break }
      pos = int(ir.next)
      ent = lookupHpack(int(ir.val), dyn)
      if ent.name == ":method" { method = ent.value }
      else if ent.name == ":path" { reqPath = ent.value }
    } else if b.has.bit(64) {
      // Literal Header Field with Incremental Indexing (01xxxxxx)
      ir = readHpackInt(buf, pos, end, 6)
      if !ir.ok { break }
      pos = int(ir.next)
      idx = int(ir.val)
      hname = ""
      if idx == 0 {
        nr = readHpackStr(buf, pos, end)
        if !nr.ok { break }
        hname = nr.val
        pos = int(nr.next)
      } else {
        hname = lookupHpack(idx, dyn).name
      }
      vr = readHpackStr(buf, pos, end)
      if !vr.ok { break }
      hval = vr.val
      pos = int(vr.next)
      if hname == ":method" { method = hval }
      else if hname == ":path" { reqPath = hval }
      dyn = [H2Header { name: hname, value: hval }, ...dyn]
      if dyn.len > 64 { dyn = dyn.slice(0, 64) }
    } else if b.has.bit(32) {
      // Dynamic Table Size Update (001xxxxx)
      ir = readHpackInt(buf, pos, end, 5)
      if !ir.ok { break }
      pos = int(ir.next)
      if int(ir.val) == 0 { dyn = [] }
    } else {
      // Literal Header Field without / never indexing (0000xxxx / 0001xxxx)
      ir = readHpackInt(buf, pos, end, 4)
      if !ir.ok { break }
      pos = int(ir.next)
      idx = int(ir.val)
      hname = ""
      if idx == 0 {
        nr = readHpackStr(buf, pos, end)
        if !nr.ok { break }
        hname = nr.val
        pos = int(nr.next)
      } else {
        hname = lookupHpack(idx, dyn).name
      }
      vr = readHpackStr(buf, pos, end)
      if !vr.ok { break }
      hval = vr.val
      pos = int(vr.next)
      if hname == ":method" { method = hval }
      else if hname == ":path" { reqPath = hval }
    }
  }
  return { method: method, path: reqPath, dyn: dyn }
}

// Strip RFC 9113 HEADERS PADDED + PRIORITY framing and decode the HPACK header block
fn decodeHeadersPayload(pay: u8[], flags: int, dynIn: list): record {
  hbStart = 0
  hbEnd = pay.len
  if flags.has.bit(H2_FLAG_PADDED) && hbStart < hbEnd {
    padLen = int(pay[hbStart])
    hbStart += 1
    hbEnd -= padLen
  }
  if flags.has.bit(H2_FLAG_PRIORITY) { hbStart += 5 }
  return decodeHeaderBlock(pay, hbStart, hbEnd, dynIn)
}

fn pushHpackInt(bb: u8[], prefixBits: int, firstMask: int, val: int) {
  maxP = (1).shl(prefixBits) - 1
  if val < maxP {
    bb.push.byte(firstMask.bor(val))
  } else {
    bb.push.byte(firstMask.bor(maxP))
    rem = val - maxP
    for _k in 0..6 {
      if rem < 128 {
        bb.push.byte(rem)
        break
      }
      bb.push.byte(rem.band(127).bor(128))
      rem = rem.shr(7)
    }
  }
}

fn pushHpackStr(bb: u8[], s: str) {
  bs = bytes(s)
  pushHpackInt(bb, 7, 0, bs.len)
  bb.extend(bs)
}

fn pushLiteralHeader(bb: u8[], name: str, val: str) {
  bb.push.byte(0)
  pushHpackStr(bb, name)
  pushHpackStr(bb, val)
}

fn pushIndexedNameHeader(bb: u8[], staticIdx: int, val: str) {
  pushHpackInt(bb, 4, 0, staticIdx)
  pushHpackStr(bb, val)
}

// Build initial server SETTINGS frame (MAX_CONCURRENT_STREAMS=128, MAX_FRAME_SIZE=16384)
fn encodeServerSettings(): u8[] {
  pay = bytes.builder(cap: 12)
  pay.push.u16be(3); pay.push.u32be(128)
  pay.push.u16be(5); pay.push.u32be(H2_MAX_FRAME)
  return H2Frame.encode({ ftype: H2Type.Settings, flags: 0, stream_id: 0, payload: pay.bytes() })
}

fn encodeSettingsAck(): u8[] {
  return H2Frame.encode({ ftype: H2Type.Settings, flags: H2_FLAG_ACK, stream_id: 0 })
}

fn encodePingAck(payload: u8[]): u8[] {
  return H2Frame.encode({ ftype: H2Type.Ping, flags: H2_FLAG_ACK, stream_id: 0, payload: payload })
}

fn encodeWindowUpdate(streamId: int, inc: int): u8[] {
  pay = bytes.builder(cap: 4)
  pay.push.u32be(inc.band(H2_STREAM_MASK))
  return H2Frame.encode({ ftype: H2Type.WindowUpdate, flags: 0, stream_id: streamId.band(H2_STREAM_MASK), payload: pay.bytes() })
}

// Encode HTTP/2 response HEADERS frame only (body streamed via drainStreams with RFC 9113 flow control)
fn encodeHeadersFrame(streamId: int, statusCode: str, contentType: str, cacheControl: str, bodyByteLen: int, isHead: bool): u8[] {
  hdr = bytes.builder(cap: 256)
  match statusCode {
    "200" => hdr.push.byte(136) // 0x80 | 8
    "404" => hdr.push.byte(141) // 0x80 | 13
    _     => pushIndexedNameHeader(hdr, 8, statusCode)
  }
  pushIndexedNameHeader(hdr, 31, contentType)         // content-type (31)
  pushIndexedNameHeader(hdr, 28, str(bodyByteLen))    // content-length (28)
  pushIndexedNameHeader(hdr, 24, cacheControl)        // cache-control (24)
  pushLiteralHeader(hdr, "x-content-type-options", "nosniff")
  pushLiteralHeader(hdr, "x-frame-options", "DENY")
  pushLiteralHeader(hdr, "referrer-policy", "strict-origin-when-cross-origin")
  pushLiteralHeader(hdr, "x-powered-by", "StateScript-H2")

  sendBody = !isHead && bodyByteLen > 0
  return H2Frame.encode({
    ftype: H2Type.Headers,
    flags: sendBody ? H2_FLAG_END_HEADERS : H2_FLAG_END_HEADERS.bor(H2_FLAG_END_STREAM),
    stream_id: streamId.band(H2_STREAM_MASK),
    payload: hdr.bytes(),
  })
}

// Encode one RFC 9113 DATA frame slice `[off .. off + chunkLen)`
fn encodeDataChunk(streamId: int, bodyBytes: u8[], off: int, chunkLen: int, isLast: bool): u8[] {
  return H2Frame.encode({
    ftype: H2Type.Data,
    flags: isLast ? H2_FLAG_END_STREAM : 0,
    stream_id: streamId.band(H2_STREAM_MASK),
    payload: bodyBytes.slice(off, off + chunkLen),
  })
}

// Drain flow-controlled DATA frames across all active multiplexed streams into one coalesced `out` buffer!
fn drainStreams(pendingIn: list, connWinIn: int, out: u8[]): record {
  connWin = connWinIn
  nextPending = []
  for st in pendingIn {
    curOff = int(st.off)
    curWin = int(st.win)
    tot = int(st.total)
    if curOff < tot && curWin > 0 && connWin > 0 {
      bs = st.bodyBytes
      for _c in 0..64 {
        if curOff >= tot || curWin <= 0 || connWin <= 0 { break }
        clen = int(math.min(curWin, connWin, tot - curOff, H2_MAX_FRAME))
        isLast = curOff + clen >= tot
        out.extend(encodeDataChunk(int(st.sid), bs, curOff, clen, isLast))
        curOff += clen
        curWin -= clen
        connWin -= clen
      }
    }
    if curOff < tot {
      nextPending = [...nextPending, { sid: st.sid, bodyBytes: st.bodyBytes, off: curOff, total: tot, win: curWin }]
    }
  }
  return { pending: nextPending, connSendWin: connWin }
}

// Read 31-bit unsigned WINDOW_UPDATE increment from a 4-byte payload
fn readWindowInc(payload: u8[]): int {
  return payload.u32be(0).band(H2_STREAM_MASK)
}
