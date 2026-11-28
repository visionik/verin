/// Port of jshttp/proxy-addr (MIT License) — Trusted HTTP Proxy IP Chain Resolver (v0.6 S2).
/// Upstream: https://github.com/jshttp/proxy-addr/blob/master/index.js
///
/// Uses StateScript's native pure `ip.cidr.has`, `ip.is.loopback`, and `ip.is.private`
/// for zero-RegExp IPv4/IPv6 CIDR matching and `X-Forwarded-For` chain resolution.

fn clean_ip(raw: str): str {
  s = raw.trim()
  if s.len >= 7 && s.slice(0, 7).eq.nocase("::ffff:") { return s.slice(7) }
  return s
}

fn match_rule(addr: str, rule: str): bool {
  if rule == "loopback" { return ip.is.loopback(addr) }
  if rule == "linklocal" { return ip.cidr.has("169.254.0.0/16", addr) }
  if rule == "uniquelocal" {
    return ip.cidr.has("10.0.0.0/8", addr) || ip.cidr.has("172.16.0.0/12", addr) || ip.cidr.has("192.168.0.0/16", addr)
  }
  return ip.cidr.has(rule, addr)
}

fn is_trusted(addr: str, trust: list): bool {
  s = clean_ip(addr)
  for rule in trust {
    if match_rule(s, str(rule)) { return true }
  }
  return false
}

fn build_forwarded(remote_addr: str, xff: str): list {
  addrs = [remote_addr.trim()]
  if xff.trim() == "" { return addrs }
  raw = xff.split(",")
  n = raw.len
  for i in 0..n {
    item = raw[n - 1 - i].trim()
    if item != "" { addrs.push(item) }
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
    out.push(a)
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
