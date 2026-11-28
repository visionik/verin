/// Pure StateScript RFC 9113 HTTP/2 Binary Framing & RFC 7541 HPACK Codec.
/// - Complete RFC 7541 Appendix B canonical Huffman decoder (all 256 symbols, 5..30 bits)
/// - Full HPACK Static Table (61 entries) + Dynamic Table + Integer Prefix codec
/// - RFC 9113 Frame parser & encoder (SETTINGS, PING, WINDOW_UPDATE, GOAWAY, HEADERS, chunked DATA)

// 24-byte RFC 9113 HTTP/2 connection preface: "PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"
fn isPrefacePrefix(buf: u8[]): bool {
  pref = bytes("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n")
  n = buf.len < pref.len ? buf.len : pref.len
  for i in 0..n {
    if int(buf[i]) != int(pref[i]) { return false }
  }
  return true
}

fn hasFullPreface(buf: u8[]): bool {
  return buf.len >= 24 && isPrefacePrefix(buf)
}

// RFC 7541 Appendix B canonical Huffman decoder (all 256 byte values, exact Kraft sum 2^30)
fn decodeHuffman(buf: u8[], start: int, slen: int): str {
  counts = [0,0,0,0,0,10,26,32,6,0,5,3,2,6,2,3,0,0,0,3,8,13,26,29,12,4,15,19,29,0,3]
  syms = [
    48,49,50,97,99,101,105,111,115,116,32,37,45,46,47,51,52,53,54,55,56,57,61,65,95,98,100,102,103,104,108,109,
    110,112,114,117,58,66,67,68,69,70,71,72,73,74,75,76,77,78,79,80,81,82,83,84,85,86,87,89,106,107,113,118,
    119,120,121,122,38,42,44,59,88,90,33,34,40,41,63,39,43,124,35,62,0,36,64,91,93,126,94,125,60,96,123,92,
    195,208,128,130,131,162,184,194,224,226,153,161,167,172,176,177,179,209,216,217,227,229,230,129,132,133,
    134,136,146,154,156,160,163,164,169,170,173,178,181,185,186,187,189,190,196,198,228,232,233,1,135,137,
    138,139,140,141,143,147,149,150,151,152,155,157,158,165,166,168,174,175,180,182,183,188,191,197,231,239,
    9,142,144,145,148,159,171,206,215,225,236,237,199,207,234,235,192,193,200,201,202,205,210,213,218,219,
    238,240,242,243,255,203,204,211,212,214,221,222,223,241,244,245,246,247,248,250,251,252,253,254,2,3,4,
    5,6,7,8,11,12,14,15,16,17,18,19,20,21,23,24,25,26,27,28,29,30,31,127,220,249,10,13,22
  ]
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
  sb = str.builder(cap: slen)
  for i in 0..slen { sb.push.byte(int(buf[sStart + i])) }
  return { ok: true, val: sb.str(), next: sStart + slen }
}

// RFC 7541 Appendix A Static Table (entries 1..61)
fn staticEntry(idx: int): record {
  return match idx {
    1  => { name: ":authority", value: "" }
    2  => { name: ":method", value: "GET" }
    3  => { name: ":method", value: "POST" }
    4  => { name: ":path", value: "/" }
    5  => { name: ":path", value: "/index.html" }
    6  => { name: ":scheme", value: "http" }
    7  => { name: ":scheme", value: "https" }
    8  => { name: ":status", value: "200" }
    9  => { name: ":status", value: "204" }
    10 => { name: ":status", value: "206" }
    11 => { name: ":status", value: "304" }
    12 => { name: ":status", value: "400" }
    13 => { name: ":status", value: "404" }
    14 => { name: ":status", value: "500" }
    15 => { name: "accept-charset", value: "" }
    16 => { name: "accept-encoding", value: "gzip, deflate" }
    17 => { name: "accept-language", value: "" }
    18 => { name: "accept-ranges", value: "" }
    19 => { name: "accept", value: "" }
    20 => { name: "access-control-allow-origin", value: "" }
    21 => { name: "age", value: "" }
    22 => { name: "allow", value: "" }
    23 => { name: "authorization", value: "" }
    24 => { name: "cache-control", value: "" }
    25 => { name: "content-disposition", value: "" }
    26 => { name: "content-encoding", value: "" }
    27 => { name: "content-language", value: "" }
    28 => { name: "content-length", value: "" }
    29 => { name: "content-location", value: "" }
    30 => { name: "content-range", value: "" }
    31 => { name: "content-type", value: "" }
    32 => { name: "cookie", value: "" }
    33 => { name: "date", value: "" }
    34 => { name: "etag", value: "" }
    35 => { name: "expect", value: "" }
    36 => { name: "expires", value: "" }
    37 => { name: "from", value: "" }
    38 => { name: "host", value: "" }
    39 => { name: "if-match", value: "" }
    40 => { name: "if-modified-since", value: "" }
    41 => { name: "if-none-match", value: "" }
    42 => { name: "if-range", value: "" }
    43 => { name: "if-unmodified-since", value: "" }
    44 => { name: "last-modified", value: "" }
    45 => { name: "link", value: "" }
    46 => { name: "location", value: "" }
    47 => { name: "max-forwards", value: "" }
    48 => { name: "proxy-authenticate", value: "" }
    49 => { name: "proxy-authorization", value: "" }
    50 => { name: "range", value: "" }
    51 => { name: "referer", value: "" }
    52 => { name: "refresh", value: "" }
    53 => { name: "retry-after", value: "" }
    54 => { name: "server", value: "" }
    55 => { name: "set-cookie", value: "" }
    56 => { name: "strict-transport-security", value: "" }
    57 => { name: "transfer-encoding", value: "" }
    58 => { name: "user-agent", value: "" }
    59 => { name: "vary", value: "" }
    60 => { name: "via", value: "" }
    61 => { name: "www-authenticate", value: "" }
    _  => { name: "", value: "" }
  }
}

fn lookupHpack(idx: int, dyn: list): record {
  if idx >= 1 && idx <= 61 { return staticEntry(idx) }
  di = idx - 62
  if di >= 0 && di < dyn.len { return dyn[di] }
  return { name: "", value: "" }
}

// Decodes an HPACK header block fragment, updating dynamic table & extracting `:method` and `:path`.
fn decodeHeaderBlock(buf: u8[], start: int, end: int, dynIn: list): record {
  pos = start
  method = "GET"
  path = "/"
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
      else if ent.name == ":path" { path = ent.value }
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
      else if hname == ":path" { path = hval }
      dyn = [{ name: hname, value: hval }, ...dyn]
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
      else if hname == ":path" { path = hval }
    }
  }
  return { method: method, path: path, dyn: dyn }
}

// Parse one RFC 9113 9-byte frame header + payload bounds
fn tryReadFrame(buf: u8[]): record {
  n = buf.len
  if n < 9 { return { status: "needMore" } }
  flen = int(buf[0]).shl(16).bor(int(buf[1]).shl(8)).bor(int(buf[2]))
  if n < 9 + flen { return { status: "needMore" } }
  ftype = int(buf[3])
  flags = int(buf[4])
  sid = int(buf[5]).band(127).shl(24).bor(int(buf[6]).shl(16)).bor(int(buf[7]).shl(8)).bor(int(buf[8]))
  return {
    status: "ok",
    length: flen,
    type: ftype,
    flags: flags,
    streamId: sid,
    payStart: 9,
    payEnd: 9 + flen,
    consumed: 9 + flen,
  }
}

fn pushFrameHeader(out: u8[], flen: int, ftype: int, flags: int, streamId: int) {
  out.push(flen.shr(16).band(255))
  out.push(flen.shr(8).band(255))
  out.push(flen.band(255))
  out.push(ftype.band(255))
  out.push(flags.band(255))
  out.push(streamId.shr(24).band(127))
  out.push(streamId.shr(16).band(255))
  out.push(streamId.shr(8).band(255))
  out.push(streamId.band(255))
}

fn pushHpackInt(out: u8[], prefixBits: int, firstMask: int, val: int) {
  maxP = (1).shl(prefixBits) - 1
  if val < maxP {
    out.push(firstMask.bor(val))
  } else {
    out.push(firstMask.bor(maxP))
    rem = val - maxP
    for _k in 0..6 {
      if rem < 128 {
        out.push(rem)
        break
      }
      out.push(rem.band(127).bor(128))
      rem = rem.shr(7)
    }
  }
}

fn pushHpackStr(out: u8[], s: str) {
  bs = bytes(s)
  pushHpackInt(out, 7, 0, bs.len)
  out.extend(bs)
}

fn pushLiteralHeader(out: u8[], name: str, val: str) {
  out.push(0) // Literal Header Field without Indexing — New Name
  pushHpackStr(out, name)
  pushHpackStr(out, val)
}

fn pushIndexedNameHeader(out: u8[], staticIdx: int, val: str) {
  pushHpackInt(out, 4, 0, staticIdx)
  pushHpackStr(out, val)
}

// Build initial server SETTINGS frame (MAX_CONCURRENT_STREAMS=128, MAX_FRAME_SIZE=16384)
fn encodeServerSettings(): u8[] {
  out = u8[](cap: 21)
  pushFrameHeader(out, 12, 4, 0, 0)
  // SETTINGS_MAX_CONCURRENT_STREAMS (0x03) = 128
  out.push(0); out.push(3); out.push(0); out.push(0); out.push(0); out.push(128)
  // SETTINGS_MAX_FRAME_SIZE (0x05) = 16384 (0x4000)
  out.push(0); out.push(5); out.push(0); out.push(0); out.push(64); out.push(0)
  return out
}

fn encodeSettingsAck(): u8[] {
  out = u8[](cap: 9)
  pushFrameHeader(out, 0, 4, 1, 0)
  return out
}

fn encodePingAck(buf: u8[], start: int): u8[] {
  out = u8[](cap: 17)
  pushFrameHeader(out, 8, 6, 1, 0)
  for i in 0..8 { out.push(int(buf[start + i])) }
  return out
}

fn encodeWindowUpdate(streamId: int, inc: int): u8[] {
  out = u8[](cap: 13)
  pushFrameHeader(out, 4, 8, 0, streamId)
  out.push(inc.shr(24).band(127))
  out.push(inc.shr(16).band(255))
  out.push(inc.shr(8).band(255))
  out.push(inc.band(255))
  return out
}

// Encode HTTP/2 response HEADERS frame only (body streamed via encodeDataChunk with RFC 9113 flow control)
fn encodeHeadersFrame(streamId: int, statusCode: str, contentType: str, cacheControl: str, bodyByteLen: int, isHead: bool): u8[] {
  hdr = u8[](cap: 256)
  if statusCode == "200" {
    hdr.push(136) // 0x80 | 8
  } else if statusCode == "404" {
    hdr.push(141) // 0x80 | 13
  } else {
    pushIndexedNameHeader(hdr, 8, statusCode)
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
  out = u8[](cap: 9 + hdr.len)
  pushFrameHeader(out, hdr.len, 1, hdrFlags, streamId)
  for i in 0..hdr.len { out.push(int(hdr[i])) }
  return out
}

// Encode one RFC 9113 DATA frame slice `[off .. off + chunkLen)`
fn encodeDataChunk(streamId: int, bodyBytes: u8[], off: int, chunkLen: int, isLast: bool): u8[] {
  out = u8[](cap: 9 + chunkLen)
  pushFrameHeader(out, chunkLen, 0, isLast ? 1 : 0, streamId)
  for i in 0..chunkLen { out.push(int(bodyBytes[off + i])) }
  return out
}

// Read 31-bit unsigned WINDOW_UPDATE increment
fn readWindowInc(buf: u8[], start: int): int {
  return int(buf[start]).band(127).shl(24).bor(int(buf[start + 1]).shl(16)).bor(int(buf[start + 2]).shl(8)).bor(int(buf[start + 3]))
}
