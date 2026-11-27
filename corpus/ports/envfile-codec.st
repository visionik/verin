/// Port of bevry/envfile (MIT License) — Round-Trip .env Parser & Shell-Quoted Serializer.
/// Upstream: https://github.com/bevry/envfile
///
/// Bidirectional `.env` codec:
/// - `parse(src)`: parses `KEY=VALUE`, strips optional `export ` prefix, handles single/double quotes & escapes, blocks `__proto__`/`constructor`/`prototype`
/// - `stringify(env_rec)`: emits clean `.env` lines, automatically quoting values containing whitespace, `#`, `=`, quotes, or newlines.

fn parse_envfile(src: str): record {
  lines = src.replace("\r\n", "\n").split("\n")
  out = {}
  for raw in lines {
    line = str(raw).trim()
    if line != "" && !line.starts("#") {
      if line.starts("export ") { line = line.slice(7).trim() }
      eq = line.indexOf("=")
      if eq > 0 {
        k = line.slice(0, eq).trim()
        v = line.slice(eq + 1).trim()
        if v.len >= 2 && v.starts("\"") && v.ends("\"") {
          v = v.slice(1, v.len - 1).replace("\\n", "\n").replace("\\\"", "\"").replace("\\\\", "\\")
        } else if v.len >= 2 && v.starts("'") && v.ends("'") {
          v = v.slice(1, v.len - 1)
        } else {
          hash = v.indexOf(" #")
          if hash >= 0 { v = v.slice(0, hash).trim() }
        }
        if k != "" && k != "__proto__" && k != "constructor" && k != "prototype" {
          out = out.set(k, v)
        }
      }
    }
  }
  return out
}

fn needs_quotes(v: str): bool {
  return v.has(" ") || v.has("\t") || v.has("\n") || v.has("#") || v.has("\"") || v.has("'") || v.has("=")
}

fn stringify_envfile(rec: record): str {
  ks = rec.keys()
  lines = []
  for k in ks {
    kn = str(k)
    v = str(rec[kn])
    if needs_quotes(v) {
      esc = v.replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", "\\n")
      lines = [...lines, kn + "=\"" + esc + "\""]
    } else {
      lines = [...lines, kn + "=" + v]
    }
  }
  return lines.join("\n")
}

view parse(src: str): record = parse_envfile(src)
view stringify(rec: record): str = stringify_envfile(rec)

state ready {
  on roundtrip(src: str) -> done(stringify_envfile(parse_envfile(src)))
}

final state done(rendered)
