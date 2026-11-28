/// Run-Length Encoding (RLE) Byte Compression Codec (MIT License).
/// Inspired by TIFF PackBits / standard RLE binary framing.
///
/// Lossless byte-stream RLE compressor & bounded decompressor:
/// - `encode(bytes)`: packs consecutive runs of length 1..255 into `[count, value]` pairs using `i32[]`
/// - `decode(pairs, max_bytes)`: inflates in linear time with strict `max_bytes` DoS guard!

fn encode_rle(bs: list): list {
  n = bs.len
  if n == 0 { return [] }
  out = i32[](cap: n * 2)
  i = 0
  for _outer in 0..n {
    if i >= n { break }
    val = int(bs[i])
    run = 1
    for _r in 0..254 {
      if i + run >= n || int(bs[i + run]) != val { break }
      run += 1
    }
    out.push(run)
    out.push(val)
    i += run
  }
  return out
}

fn decode_rle(enc: list, max_bytes: int): record {
  n = enc.len
  if n.band(1) != 0 { return { ok: false, bytes: [], error: "odd RLE stream length" } }
  out = i32[](cap: n * 2)
  i = 0
  for _p in 0..n {
    if i >= n { break }
    cnt = int(enc[i])
    val = int(enc[i + 1])
    if cnt <= 0 || out.len + cnt > max_bytes {
      return { ok: false, bytes: [], error: "RLE decompression bomb limit exceeded" }
    }
    for _c in 0..cnt {
      out.push(val)
    }
    i += 2
  }
  return { ok: true, bytes: out }
}

view encode(bs: list): list = encode_rle(bs)
view decode(enc: list, max_bytes: int = 65536): record = decode_rle(enc, max_bytes)

state ready {
  on compress(bs: list) -> done(encode_rle(bs))
}

final state done(compressed)
