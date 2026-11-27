/// Port of squeeks/glossy (MIT License) — RFC 5424 Syslog Message Parser & Formatter.
/// Upstream: https://github.com/squeeks/glossy/blob/master/lib/glossy/parse.js
///
/// Parses RFC 5424 Syslog frames: `<PRI>VER TIMESTAMP HOSTNAME APP-NAME PROCID MSGID [SD] MSG`
/// - Decodes `<PRI>` into `facility` (0..23) and `severity` (0..7)
/// - Parses structured data `[id k="v" ...]` elements & message payload
/// - Zero RegExp backtracking; validates PRI bounds (`0 <= pri <= 191`).

fn parse_syslog_5424(raw: str): record {
  s = raw.trim()
  if !s.starts("<") { return { ok: false, error: "missing <PRI>" } }
  gt = s.indexOf(">")
  if gt <= 1 || gt > 4 { return { ok: false, error: "invalid <PRI>" } }
  pri_s = s.slice(1, gt)
  if !pri_s.matches("^[0-9]+$") { return { ok: false, error: "non-numeric PRI" } }
  pri = int(pri_s)
  if pri < 0 || pri > 191 { return { ok: false, error: "PRI out of range" } }
  facility = int(math.floor(pri / 8))
  severity = pri % 8

  rest = s.slice(gt + 1)
  // Expect 6 space-separated header fields: VER TS HOST APP PROCID MSGID
  fields = []
  pos = 0
  n = rest.len
  for _f in 0..6 {
    if pos >= n { return { ok: false, error: "truncated RFC 5424 header" } }
    sp = rest.indexOf(" ", pos)
    if sp < 0 {
      fields = [...fields, rest.slice(pos)]
      pos = n
    } else {
      fields = [...fields, rest.slice(pos, sp)]
      pos = sp + 1
    }
  }
  if fields.len < 6 { return { ok: false, error: "incomplete header" } }

  // Structured data: either "-" or "[sdId k=\"v\" ...]"
  sd = {}
  msg = ""
  if pos < n {
    if rest.slice(pos, pos + 1) == "-" {
      pos += 1
      if pos < n && rest.slice(pos, pos + 1) == " " { pos += 1 }
      msg = pos < n ? rest.slice(pos) : ""
    } else if rest.slice(pos, pos + 1) == "[" {
      rb = rest.indexOf("]", pos + 1)
      if rb < 0 { return { ok: false, error: "unclosed structured data" } }
      sd_body = rest.slice(pos + 1, rb)
      sp0 = sd_body.indexOf(" ")
      if sp0 > 0 {
        sd_id = sd_body.slice(0, sp0)
        kv_part = sd_body.slice(sp0 + 1).trim()
        kv_map = {}
        // Parse k="v" pairs
        kpos = 0
        kn = kv_part.len
        for _kv in 0..32 {
          if kpos >= kn { break }
          eq = kv_part.indexOf("=\"", kpos)
          if eq < 0 { break }
          k = kv_part.slice(kpos, eq).trim()
          q2 = kv_part.indexOf("\"", eq + 2)
          if q2 < 0 { break }
          v = kv_part.slice(eq + 2, q2)
          kv_map = kv_map.set(k, v)
          kpos = q2 + 1
        }
        sd = sd.set(sd_id, kv_map)
      }
      pos = rb + 1
      if pos < n && rest.slice(pos, pos + 1) == " " { pos += 1 }
      msg = pos < n ? rest.slice(pos) : ""
    } else {
      msg = rest.slice(pos)
    }
  }

  return {
    ok: true,
    pri: pri,
    facility: facility,
    severity: severity,
    version: int(fields[0]),
    timestamp: fields[1],
    host: fields[2],
    app: fields[3],
    pid: fields[4],
    msgid: fields[5],
    structured_data: sd,
    message: msg
  }
}

view parse(raw: str): record = parse_syslog_5424(raw)

state ready {
  on ingest(raw: str) -> done(parse_syslog_5424(raw))
}

final state done(parsed)
