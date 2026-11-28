/// Port of jshttp/content-disposition (MIT License) — RFC 6266 Content-Disposition Parser & Formatter.
/// Upstream: https://github.com/jshttp/content-disposition/blob/master/index.js
///
/// Zero-RegExp RFC 6266 & RFC 5987 Content-Disposition codec:
/// - Parses `attachment; filename="report.pdf"; filename*=UTF-8''report%202026.pdf`
/// - Unescapes RFC 2616 quoted-pairs (`\"`, `\\`) and prefers RFC 5987 `filename*` over ASCII `filename`
/// - Strips directory traversal prefixes (`/` and `\`) when formatting download filenames
/// - Prototype-safe parameter insertion blocks `__proto__`/`constructor`/`prototype`.

fn unquote_param(v: str): str {
  if v.len < 2 || !v.starts("\"") || !v.ends("\"") { return v }
  inner = v.slice(1, v.len - 1)
  if !inner.has("\\") { return inner }
  out = ""
  i = 0
  n = inner.len
  for _k in 0..n {
    if i >= n { break }
    ch = inner.slice(i, i + 1)
    if ch == "\\" && i + 1 < n {
      out = out + inner.slice(i + 1, i + 2)
      i += 2
    } else {
      out = out + ch
      i += 1
    }
  }
  return out
}

fn decode_ext_val(v: str): str {
  q1 = v.indexOf("'")
  if q1 < 0 { return v }
  q2 = v.indexOf("'", q1 + 1)
  if q2 < 0 { return v }
  return v.slice(q2 + 1).uriDecode()
}

fn parse_cd(header: str): record {
  s = header.trim()
  if s == "" { return { ok: false, type: "", parameters: {} } }
  semi = s.indexOf(";")
  dtype = (semi >= 0 ? s.slice(0, semi) : s).trim().lower()
  if dtype == "" { return { ok: false, type: "", parameters: {} } }
  params = {}
  if semi >= 0 {
    rest = s.slice(semi + 1)
    n = rest.len
    i = 0
    for _p in 0..32 {
      if i >= n { break }
      // skip OWS & ;
      for _w in 0..n {
        if i >= n { break }
        c = rest.slice(i, i + 1)
        if c != " " && c != "\t" && c != ";" { break }
        i += 1
      }
      if i >= n { break }
      eq = rest.indexOf("=", i)
      if eq < 0 { break }
      key = rest.slice(i, eq).trim().lower()
      i = eq + 1
      for _w2 in 0..n {
        if i >= n { break }
        c = rest.slice(i, i + 1)
        if c != " " && c != "\t" { break }
        i += 1
      }
      val = ""
      if i < n && rest.slice(i, i + 1) == "\"" {
        st = i
        i += 1
        for _q in 0..n {
          if i >= n { break }
          ch = rest.slice(i, i + 1)
          if ch == "\\" && i + 1 < n {
            i += 2
          } else if ch == "\"" {
            i += 1
            break
          } else {
            i += 1
          }
        }
        val = unquote_param(rest.slice(st, i))
      } else {
        nx = rest.indexOf(";", i)
        if nx < 0 {
          val = rest.slice(i).trim()
          i = n
        } else {
          val = rest.slice(i, nx).trim()
          i = nx + 1
        }
      }
      if key != "" && key != "__proto__" && key != "constructor" && key != "prototype" {
        if key.ends("*") {
          base_k = key.slice(0, key.len - 1)
          params = params.set(base_k, decode_ext_val(val))
        } else if !params.has(key) {
          params = params.set(key, val)
        }
      }
    }
  }
  return { ok: true, type: dtype, parameters: params }
}

fn safe_basename(p: str): str {
  s = p.replace("\\", "/")
  last = -1
  for i in 0..s.len {
    if s.slice(i, i + 1) == "/" { last = i }
  }
  return last >= 0 ? s.slice(last + 1) : s
}

fn format_cd(filename: str, dtype: str): str {
  t = dtype == "" ? "attachment" : dtype.lower()
  if filename == "" { return t }
  bn = safe_basename(filename).replace("\\", "\\\\").replace("\"", "\\\"")
  return t + "; filename=\"" + bn + "\""
}

view parse(header: str): record = parse_cd(header)
view format(filename: str, dtype: str = "attachment"): str = format_cd(filename, dtype)

state ready {
  on decode(header: str) -> done(parse_cd(header))
}

final state done(parsed)
