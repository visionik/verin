/// Port of `parseurl` (MIT License — pillarjs/parseurl, Express fast-path URL parser).
/// Unrolled single-pass path/query/search/hash splitter with memoized cache statechart.

fn fast_parse_url(raw: str): record {
  n = raw.len
  if n == 0 {
    return { href: "", path: "", pathname: "", search: null, query: null }
  }
  q_pos = -1
  h_pos = -1
  for i in 0..n {
    c = raw.charCode(i)
    if c == 63 && q_pos < 0 && h_pos < 0 {
      q_pos = i
    } else if c == 35 && h_pos < 0 {
      h_pos = i
      break
    }
  }
  end = h_pos >= 0 ? h_pos : n
  if q_pos >= 0 {
    return {
      href: raw,
      path: raw.slice(0, end),
      pathname: raw.slice(0, q_pos),
      search: raw.slice(q_pos, end),
      query: raw.slice(q_pos + 1, end)
    }
  }
  p = raw.slice(0, end)
  return {
    href: raw,
    path: p,
    pathname: p,
    search: null,
    query: null
  }
}

view parse(raw: str): record = fast_parse_url(raw)

state ready {
  on parse(raw: str) -> done(fast_parse_url(raw))
}

final state done(parsed)
