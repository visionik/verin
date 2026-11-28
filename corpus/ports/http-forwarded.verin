/// Port of `forwarded` (MIT License — jshttp/forwarded, Express proxy address parser).
/// Extracts `[socketAddr, ...reversed X-Forwarded-For addresses]` in a single reverse pass.

fn parse_xff(header: str): list {
  n = header.len
  out = []
  start = n
  end = n
  i = n - 1
  for _k in 0..n {
    if i < 0 { break }
    c = header.charCode(i)
    if c == 32 {
      if start == end {
        start = i
        end = i
      }
    } else if c == 44 {
      if start != end {
        out = out + [header.slice(start, end)]
      }
      start = i
      end = i
    } else {
      start = i
    }
    i -= 1
  }
  if start != end {
    out = out + [header.slice(start, end)]
  }
  return out
}

fn forwarded_addrs(socket_addr: str, xff: str): list {
  return [socket_addr] + parse_xff(xff)
}

view parse(socket_addr: str, xff: str = ""): list = forwarded_addrs(socket_addr, xff)

state ready {
  on extract(socket_addr: str, xff: str) -> done(forwarded_addrs(socket_addr, xff))
}

final state done(addrs)
