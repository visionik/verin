/// Pure StateScript RFC 9113 HTTP/2 Binary Framing & RFC 7541 HPACK Codec.
/// - Declarative `frame H2Frame` wire specification (auto-generates RFC ASCII wire diagram!)
/// - Nominal `enum H2Type: u8` frame types + `struct H2Header`
/// - Zero-copy `bytes.builder()`, `u24be`/`u32be`/`u16be` endian primitives, and `bytes.starts`
/// - Compact `bytes.hex.decode` RFC 7541 Appendix B canonical Huffman tables (all 256 symbols)
/// - Full HPACK Static Table (61 entries) + Dynamic Table + Integer Prefix codec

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
  len: u24be,
  ftype: u8,
  flags: u8,
  stream_id: u32be,
  payload: bytes[len],
}

struct H2Header {
  name: str,
  value: str
}

// 24-byte RFC 9113 HTTP/2 connection preface: "PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"
fn isPrefacePrefix(buf: u8[]): bool {
  pref = bytes("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n")
  return buf.len >= pref.len ? buf.starts(pref) : pref.starts(buf)
}

fn hasFullPreface(buf: u8[]): bool {
  return buf.starts(bytes("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"))
}

// RFC 7541 Appendix B canonical Huffman decoder (all 256 byte values, exact Kraft sum 2^30)
fn decodeHuffman(buf: u8[], start: int, slen: int): str {
  counts = bytes.hex.decode("00000000000a1a20060005030206020300000003080d1a1d0c040f131d0003")
  syms = bytes.hex.decode("303132616365696f737420252d2e2f333435363738393d415f62646667686c6d6e7072753a42434445464748494a4b4c4d4e4f5051525354555657596a6b71767778797a262a2c3b585a212228293f272b7c233e0024405b5d7e5e7d3c607b5cc3d0808283a2b8c2e0e299a1a7acb0b1b3d1d8d9e3e5e68184858688929a9ca0a3a4a9aaadb2b5b9babbbdbec4c6e4e8e90187898a8b8c8d8f93959697989b9d9ea5a6a8aeafb4b6b7bcbfc5e7ef098e9091949fabced7e1ecedc7cfeaebc0c1c8c9cacdd2d5dadbeef0f2f3ffcbccd3d4d6dddedff1f4f5f6f7f8fafbfcfdfe020304050607080b0c0e0f1011121314151718191a1b1c1d1e1f7fdcf90a0d16")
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
        cnt = int(counts[clen])
        if code - first < cnt {
          sb.push.byte(int(syms[idx + (code - first)]))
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
  huff = int(buf[pos]).band(128) != 0
  ir = readHpackInt(buf, pos, end, 7)
  if !ir.ok { return { ok: false, val: "", next: pos } }
  slen = int(ir.val)
  sStart = int(ir.next)
  if sStart + slen > end { return { ok: false, val: "", next: end } }
  if huff {
    return { ok: true, val: decodeHuffman(buf, sStart, slen), next: sStart + slen }
  }
  return { ok: true, val: buf.slice(sStart, sStart + slen).str(), next: sStart + slen }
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
    if b.band(128) != 0 {
      // Indexed Header Field (1xxxxxxx)
      ir = readHpackInt(buf, pos, end, 7)
      if !ir.ok { break }
      pos = int(ir.next)
      ent = lookupHpack(int(ir.val), dyn)
      if ent.name == ":method" { method = ent.value }
      else if ent.name == ":path" { reqPath = ent.value }
    } else if b.band(64) != 0 {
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
    } else if b.band(32) != 0 {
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

// Parse one RFC 9113 9-byte frame header + payload bounds using native endian readers
fn tryReadFrame(buf: u8[]): record {
  if buf.len < 9 { return { status: "needMore" } }
  flen = buf.u24be(0)
  if buf.len < 9 + flen { return { status: "needMore" } }
  return {
    status: "ok",
    length: flen,
    type: int(buf[3]),
    flags: int(buf[4]),
    streamId: buf.u32be(5).band(2147483647),
    payStart: 9,
    payEnd: 9 + flen,
    consumed: 9 + flen,
  }
}

fn pushFrameHeader(bb: u8[], flen: int, ftype: int, flags: int, streamId: int) {
  bb.push.u24be(flen)
  bb.push.byte(ftype)
  bb.push.byte(flags)
  bb.push.u32be(streamId.band(2147483647))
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
  bb.push.byte(0) // Literal Header Field without Indexing — New Name
  pushHpackStr(bb, name)
  pushHpackStr(bb, val)
}

fn pushIndexedNameHeader(bb: u8[], staticIdx: int, val: str) {
  pushHpackInt(bb, 4, 0, staticIdx)
  pushHpackStr(bb, val)
}

// Build initial server SETTINGS frame (MAX_CONCURRENT_STREAMS=128, MAX_FRAME_SIZE=16384)
fn encodeServerSettings(): u8[] {
  bb = bytes.builder(cap: 21)
  pushFrameHeader(bb, 12, H2Type.Settings, 0, 0)
  bb.push.u16be(3); bb.push.u32be(128)    // SETTINGS_MAX_CONCURRENT_STREAMS
  bb.push.u16be(5); bb.push.u32be(16384)  // SETTINGS_MAX_FRAME_SIZE
  return bb.bytes()
}

fn encodeSettingsAck(): u8[] {
  bb = bytes.builder(cap: 9)
  pushFrameHeader(bb, 0, H2Type.Settings, 1, 0)
  return bb.bytes()
}

fn encodePingAck(buf: u8[], start: int): u8[] {
  bb = bytes.builder(cap: 17)
  pushFrameHeader(bb, 8, H2Type.Ping, 1, 0)
  bb.extend(buf.slice(start, start + 8))
  return bb.bytes()
}

fn encodeWindowUpdate(streamId: int, inc: int): u8[] {
  bb = bytes.builder(cap: 13)
  pushFrameHeader(bb, 4, H2Type.WindowUpdate, 0, streamId)
  bb.push.u32be(inc.band(2147483647))
  return bb.bytes()
}

// Encode HTTP/2 response HEADERS frame only (body streamed via encodeDataChunk with RFC 9113 flow control)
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
  hdrFlags = sendBody ? 4 : 5 // END_HEADERS (4) [+ END_STREAM (1)]
  hb = hdr.bytes()
  bb = bytes.builder(cap: 9 + hb.len)
  pushFrameHeader(bb, hb.len, H2Type.Headers, hdrFlags, streamId)
  bb.extend(hb)
  return bb.bytes()
}

// Encode one RFC 9113 DATA frame slice `[off .. off + chunkLen)`
fn encodeDataChunk(streamId: int, bodyBytes: u8[], off: int, chunkLen: int, isLast: bool): u8[] {
  bb = bytes.builder(cap: 9 + chunkLen)
  pushFrameHeader(bb, chunkLen, H2Type.Data, isLast ? 1 : 0, streamId)
  bb.extend(bodyBytes.slice(off, off + chunkLen))
  return bb.bytes()
}

// Read 31-bit unsigned WINDOW_UPDATE increment
fn readWindowInc(buf: u8[], start: int): int {
  return buf.u32be(start).band(2147483647)
}
