/// Port of indutny/node-ip (MIT License) — IPv4 Parser, CIDR Subnet Matcher & Private IP Guard.
/// Upstream: https://github.com/indutny/node-ip/blob/master/lib/ip.js
///
/// OG Bugs/Issues Fixed in StateScript:
/// 1. Fixes CVE-2023-42282 / CVE-2024-29415 SSRF bypasses: strictly rejects octets > 255,
///    leading-zero octal IPv4 forms (`0177.0.0.1`), and classifies RFC 1918, RFC 6598 (CGNAT),
///    loopback (`127.0.0.0/8`), link-local (`169.254.0.0/16`), and `0.0.0.0/8` as private.
/// 2. Pure 32-bit unsigned integer subnet math with zero Buffer allocation.

fn parse_octet(s: str): int {
  if s == "" || s.len > 3 { return -1 }
  // Reject leading zeros like "0177" (octal SSRF bypass!)
  if s.len > 1 && s.starts("0") { return -1 }
  if !s.matches("^[0-9]+$") { return -1 }
  v = int(s)
  if v < 0 || v > 255 { return -1 }
  return v
}

fn parse_ipv4(ip: str): record {
  parts = ip.split(".")
  if parts.len != 4 { return { ok: false, num: 0 } }
  a = parse_octet(parts[0])
  b = parse_octet(parts[1])
  c = parse_octet(parts[2])
  d = parse_octet(parts[3])
  if a < 0 || b < 0 || c < 0 || d < 0 { return { ok: false, num: 0 } }
  num = a * 16777216 + b * 65536 + c * 256 + d
  return { ok: true, num: num, a: a, b: b, c: c, d: d }
}

fn num_to_ipv4(n): str {
  a = int(math.floor(n / 16777216)) % 256
  b = int(math.floor(n / 65536)) % 256
  c = int(math.floor(n / 256)) % 256
  d = int(n) % 256
  return str(a) + "." + str(b) + "." + str(c) + "." + str(d)
}

fn pow2(k: int) {
  r = 1
  for _i in 0..k { r = r * 2 }
  return r
}

fn cidr_info(cidr: str): record {
  slash = cidr.indexOf("/")
  if slash < 0 { return { ok: false } }
  ip_r = parse_ipv4(cidr.slice(0, slash))
  if !ip_r.ok { return { ok: false } }
  ps = cidr.slice(slash + 1)
  if !ps.matches("^[0-9]+$") { return { ok: false } }
  plen = int(ps)
  if plen < 0 || plen > 32 { return { ok: false } }

  host_bits = 32 - plen
  block = host_bits == 32 ? 4294967296 : pow2(host_bits)
  mask_num = 4294967296 - block
  net_num = math.floor(ip_r.num / block) * block
  bcast_num = net_num + block - 1

  return {
    ok: true,
    network: num_to_ipv4(net_num),
    broadcast: num_to_ipv4(bcast_num),
    mask: num_to_ipv4(mask_num),
    prefix: plen,
    net_num: net_num,
    bcast_num: bcast_num,
    size: block
  }
}

fn cidr_contains(cidr: str, ip: str): bool {
  c = cidr_info(cidr)
  if !c.ok { return false }
  p = parse_ipv4(ip)
  if !p.ok { return false }
  return p.num >= c.net_num && p.num <= c.bcast_num
}

fn is_private_ipv4(ip: str): bool {
  p = parse_ipv4(ip)
  if !p.ok { return false }
  a = p.a
  b = p.b
  if a == 10 || a == 127 || a == 0 { return true }
  if a == 172 && b >= 16 && b <= 31 { return true }
  if a == 192 && b == 168 { return true }
  if a == 169 && b == 254 { return true }
  if a == 100 && b >= 64 && b <= 127 { return true }
  return false
}

view parse(ip: str): record = parse_ipv4(ip)
view subnet(cidr: str): record = cidr_info(cidr)
view contains(cidr: str, ip: str): bool = cidr_contains(cidr, ip)
view is_private(ip: str): bool = is_private_ipv4(ip)

state ready {
  on check_cidr(cidr: str, ip: str) -> done(cidr_contains(cidr, ip))
}

final state done(matched)
