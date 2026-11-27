/// Port of jshttp/proxy-addr (MIT License) — Trusted HTTP Proxy IP Chain Resolver.
/// Upstream: https://github.com/jshttp/proxy-addr/blob/master/index.js
///
/// Zero-dependency, zero-RegExp IPv4 & IPv4-mapped IPv6 CIDR matcher + `X-Forwarded-For`
/// chain walker:
/// - Expands Express named trust ranges (`loopback`, `linklocal`, `uniquelocal`).
/// - Walks from `remote_addr` right-to-left through `X-Forwarded-For`, stopping at the
///   first untrusted hop to prevent client header spoofing.
/// - Pure bitwise u32 CIDR matching via hardware `math.bshl` / `math.bshr` / `math.bor`.

fn parse_ipv4(raw: str): record {
  s = raw.trim()
  if s.lower().starts("::ffff:") { s = s.slice(7, s.len) }
  parts = s.split(".")
  if parts.len != 4 { return { ok: false, ip: 0 } }
  val = 0
  for p in parts {
    if p == "" || p.len > 3 { return { ok: false, ip: 0 } }
    for j in 0..p.len {
      ch = p.slice(j, j + 1)
      if ch < "0" || ch > "9" { return { ok: false, ip: 0 } }
    }
    oct = int(p)
    if oct < 0 || oct > 255 { return { ok: false, ip: 0 } }
    val = val * 256 + oct
  }
  return { ok: true, ip: val }
}

fn match_cidr_rule(ip_val: int, ip_str: str, rule: str): bool {
  if rule == "loopback" {
    return ip_str == "::1" || match_cidr_rule(ip_val, ip_str, "127.0.0.0/8")
  }
  if rule == "linklocal" {
    return match_cidr_rule(ip_val, ip_str, "169.254.0.0/16")
  }
  if rule == "uniquelocal" {
    return match_cidr_rule(ip_val, ip_str, "10.0.0.0/8") || match_cidr_rule(ip_val, ip_str, "172.16.0.0/12") || match_cidr_rule(ip_val, ip_str, "192.168.0.0/16")
  }
  if ip_val < 0 { return ip_str == rule }
  slash = rule.indexOf("/")
  net_str = slash >= 0 ? rule.slice(0, slash) : rule
  bits = slash >= 0 ? int(rule.slice(slash + 1, rule.len)) : 32
  if bits <= 0 || bits > 32 { return false }
  np = parse_ipv4(net_str)
  if !np.ok { return false }
  shift = 32 - bits
  if shift == 0 { return ip_val == np.ip }
  return math.bshr(ip_val, shift) == math.bshr(np.ip, shift)
}

fn is_trusted(addr: str, trust: list): bool {
  s = addr.trim()
  p = parse_ipv4(s)
  ip_val = p.ok ? p.ip : -1
  for rule in trust {
    if match_cidr_rule(ip_val, s, str(rule)) { return true }
  }
  return false
}

fn build_forwarded(remote_addr: str, xff: str): list {
  addrs = [remote_addr.trim()]
  if xff.trim() == "" { return addrs }
  raw = xff.split(",")
  // X-Forwarded-For is oldest-left to newest-right; proxy-addr orders [remote, newest, ..., oldest]
  n = raw.len
  for i in 0..n {
    item = raw[n - 1 - i].trim()
    if item != "" { addrs = [...addrs, item] }
  }
  return addrs
}

fn resolve_all(remote_addr: str, xff: str, trust: list): list {
  addrs = build_forwarded(remote_addr, xff)
  if trust.len == 0 { return [addrs[0]] }
  out = []
  last_idx = addrs.len - 1
  for i in 0..addrs.len {
    a = addrs[i]
    out = [...out, a]
    if i == last_idx || !is_trusted(a, trust) { break }
  }
  return out
}

fn resolve_client(remote_addr: str, xff: str, trust: list): str {
  chain = resolve_all(remote_addr, xff, trust)
  return chain[chain.len - 1]
}

view resolve(remote_addr: str, xff: str, trust: list): str = resolve_client(remote_addr, xff, trust)
view all_addrs(remote_addr: str, xff: str, trust: list): list = resolve_all(remote_addr, xff, trust)

state ready {
  on check_req(remote_addr: str, xff: str, trust: list) -> done(resolve_client(remote_addr, xff, trust))
}

final state done(client_ip)
