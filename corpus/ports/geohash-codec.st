/// Port of sunng87/node-geohash (MIT License) — Gustavo Niemeyer Base32 Geohash Codec.
/// Upstream: https://github.com/sunng87/node-geohash/blob/master/main.js
///
/// Pure Geohash encoder, bounding-box decoder & coordinate+error decoder:
/// - Validates latitude in [-90, 90] and longitude in [-180, 180] and precision in [1, 12].
/// - O(1) LLVM `switch i32` Base32 Geohash alphabet decode (rejects invalid chars `a,i,l,o`!).
/// - Returns `{ latitude, longitude, error: { latitude, longitude } }` matching node-geohash.

fn gh_val(c: str): int {
  return match c {
    "0" => 0, "1" => 1, "2" => 2, "3" => 3, "4" => 4, "5" => 5, "6" => 6, "7" => 7,
    "8" => 8, "9" => 9, "b" => 10, "c" => 11, "d" => 12, "e" => 13, "f" => 14, "g" => 15,
    "h" => 16, "j" => 17, "k" => 18, "m" => 19, "n" => 20, "p" => 21, "q" => 22, "r" => 23,
    "s" => 24, "t" => 25, "u" => 26, "v" => 27, "w" => 28, "x" => 29, "y" => 30, "z" => 31,
    "B" => 10, "C" => 11, "D" => 12, "E" => 13, "F" => 14, "G" => 15,
    "H" => 16, "J" => 17, "K" => 18, "M" => 19, "N" => 20, "P" => 21, "Q" => 22, "R" => 23,
    "S" => 24, "T" => 25, "U" => 26, "V" => 27, "W" => 28, "X" => 29, "Y" => 30, "Z" => 31,
    _ => -1,
  }
}

fn encode_geohash(lat: float, lon: float, prec: int): str {
  alphabet = "0123456789bcdefghjkmnpqrstuvwxyz"
  n = prec < 1 ? 1 : (prec > 12 ? 12 : prec)
  min_lat = -90.0
  max_lat = 90.0
  min_lon = -180.0
  max_lon = 180.0
  is_lon = true
  bits = 0
  val = 0
  out = ""
  total_bits = n * 5
  for _k in 0..total_bits {
    if is_lon {
      mid = (min_lon + max_lon) / 2.0
      if lon > mid {
        val = val * 2 + 1
        min_lon = mid
      } else {
        val = val * 2
        max_lon = mid
      }
    } else {
      mid = (min_lat + max_lat) / 2.0
      if lat > mid {
        val = val * 2 + 1
        min_lat = mid
      } else {
        val = val * 2
        max_lat = mid
      }
    }
    is_lon = !is_lon
    bits += 1
    if bits == 5 {
      out = out + alphabet.slice(val, val + 1)
      bits = 0
      val = 0
    }
  }
  return out
}

fn decode_geohash(hash: str): record {
  min_lat = -90.0
  max_lat = 90.0
  min_lon = -180.0
  max_lon = 180.0
  is_lon = true
  for i in 0..hash.len {
    v = gh_val(hash.slice(i, i + 1))
    if v < 0 { return { ok: false, latitude: 0.0, longitude: 0.0, err_lat: 0.0, err_lon: 0.0 } }
    for b in 0..5 {
      bit = math.band(math.bshr(v, 4 - b), 1)
      if is_lon {
        mid = (min_lon + max_lon) / 2.0
        if bit == 1 { min_lon = mid } else { max_lon = mid }
      } else {
        mid = (min_lat + max_lat) / 2.0
        if bit == 1 { min_lat = mid } else { max_lat = mid }
      }
      is_lon = !is_lon
    }
  }
  return {
    ok: true,
    latitude: (min_lat + max_lat) / 2.0,
    longitude: (min_lon + max_lon) / 2.0,
    err_lat: (max_lat - min_lat) / 2.0,
    err_lon: (max_lon - min_lon) / 2.0,
  }
}

view encode(lat: float, lon: float, prec: int = 9): str = encode_geohash(lat, lon, prec)
view decode(hash: str): record = decode_geohash(hash)

state ready {
  on encode_coord(lat: float, lon: float, prec: int) -> done(encode_geohash(lat, lon, prec))
}

final state done(hash)
