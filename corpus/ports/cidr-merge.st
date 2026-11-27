/// IPv4 CIDR Block Aggregator & Minimal Supernet Merger (MIT License).
/// Inspired by silverwind/cidr-tools (BSD-2-Clause / MIT).
///
/// Merges overlapping and adjacent IPv4 CIDR ranges into the minimal list of canonical supernet CIDRs:
/// - Strictly parses IPv4 octets (rejecting leading-zero octal SSRF bypasses & >255 octets)
/// - Sorts `[start, end]` intervals, coalesces overlapping/adjacent ranges, and emits maximal aligned power-of-2 CIDR blocks.

fn parse_oct(s: str): int {
  if s == "" || s.len > 3 || (s.len > 1 && s.starts("0")) || !s.matches("^[0-9]+$") { return -1 }
  v = int(s)
  return v >= 0 && v <= 255 ? v : -1
}

fn parse_cidr_range(cidr: str): record {
  sl = cidr.indexOf("/")
  ip_s = sl >= 0 ? cidr.slice(0, sl) : cidr
  pref = 32
  if sl >= 0 {
    ps = cidr.slice(sl + 1)
    if !ps.matches("^[0-9]+$") { return { ok: false, s: 0, e: 0 } }
    pref = int(ps)
    if pref < 0 || pref > 32 { return { ok: false, s: 0, e: 0 } }
  }
  parts = ip_s.split(".")
  if parts.len != 4 { return { ok: false, s: 0, e: 0 } }
  a = parse_oct(str(parts[0]))
  b = parse_oct(str(parts[1]))
  c = parse_oct(str(parts[2]))
  d = parse_oct(str(parts[3]))
  if a < 0 || b < 0 || c < 0 || d < 0 { return { ok: false, s: 0, e: 0 } }
  ip = a * 16777216 + b * 65536 + c * 256 + d
  size = math.pow(2.0, float(32 - pref))
  start_ip = math.floor(float(ip) / size) * size
  end_ip = start_ip + size - 1.0
  return { ok: true, s: start_ip, e: end_ip }
}

fn ip_to_str(ip_f: float): str {
  a = int(math.floor(ip_f / 16777216.0)) % 256
  b = int(math.floor(ip_f / 65536.0)) % 256
  c = int(math.floor(ip_f / 256.0)) % 256
  d = int(ip_f % 256.0)
  return str(a) + "." + str(b) + "." + str(c) + "." + str(d)
}

fn merge_cidrs_fn(cidrs: list): list {
  intervals = []
  for item in cidrs {
    r = parse_cidr_range(str(item))
    if r.ok {
      // Insertion sort by start ascending
      nxt = []
      placed = false
      for cur in intervals {
        if !placed && float(r.s) < float(cur.s) {
          nxt = [...nxt, r]
          placed = true
        }
        nxt = [...nxt, cur]
      }
      if !placed { nxt = [...nxt, r] }
      intervals = nxt
    }
  }
  if intervals.len == 0 { return [] }

  // Coalesce overlapping & adjacent intervals
  merged = []
  cs = float(intervals[0].s)
  ce = float(intervals[0].e)
  for i in 1..intervals.len {
    ns = float(intervals[i].s)
    ne = float(intervals[i].e)
    if ns <= ce + 1.0 {
      if ne > ce { ce = ne }
    } else {
      merged = [...merged, { s: cs, e: ce }]
      cs = ns
      ce = ne
    }
  }
  merged = [...merged, { s: cs, e: ce }]

  // Split each merged interval into maximal aligned CIDR blocks
  out = []
  for iv in merged {
    cur = float(iv.s)
    hi = float(iv.e)
    for _step in 0..64 {
      if cur > hi { break }
      max_size = 1.0
      bits = 0
      for _b in 0..32 {
        nxt_sz = max_size * 2.0
        if cur + nxt_sz - 1.0 > hi { break }
        if (cur % nxt_sz) != 0.0 { break }
        max_size = nxt_sz
        bits += 1
      }
      out = [...out, ip_to_str(cur) + "/" + str(32 - bits)]
      cur = cur + max_size
    }
  }
  return out
}

view merge(cidrs: list): list = merge_cidrs_fn(cidrs)

state ready {
  on aggregate(cidrs: list) -> done(merge_cidrs_fn(cidrs))
}

final state done(merged)
