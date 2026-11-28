/// Port of Memcached ASCII Wire Protocol Server (BSD-3-Clause / MIT Protocol Spec).
/// Reference: https://github.com/memcached/memcached/blob/master/doc/protocol.txt
/// Upstream client ref: 3rd-Eden/memcached (MIT)
///
/// Full durable in-memory Memcached ASCII protocol server statechart upgraded to v0.6
/// O(1) `map.new(...)`, `str.builder()`, and `.byte()` parsing (zero regexes):
/// - Storage commands: `set`, `add`, `replace`, `append` with flags & byte framing
/// - Retrieval commands: `get` / `gets` (multi-key support)
/// - Mutations: `delete`, `incr`, `decr` (0-floor clamping per Memcached spec), `flush_all`
/// - Diagnostics: `stats`, `version`
/// - Enforces `max_value_bytes` DoS limit & prototype-safe storage keys.

input max_value_bytes: int = 65536

var buf = ""
var store = map.new(cap: 64)
var flags_map = map.new(cap: 64)
var waiting_data = false
var cur_cmd = ""
var cur_key = ""
var cur_flags = 0
var cur_bytes = 0
var cmd_hits = 0
var cmd_misses = 0
var total_cmds = 0

invariant max_value_bytes > 0
invariant total_cmds >= 0

fn is_unsafe_key(k: str): bool {
  return k == "__proto__" || k == "constructor" || k == "prototype"
}

fn is_digits(s: str): bool {
  n = s.len
  if n == 0 { return false }
  for i in 0..n {
    c = s.byte(i)
    if c < 48 || c > 57 { return false }
  }
  return true
}

fn split_spaces(s: str): list {
  raw = s.split(" ")
  out = []
  for p in raw {
    if p != "" { out = [...out, p] }
  }
  return out
}

state serving {
  on feed(chunk: str) {
    buf = buf.len == 0 ? chunk : buf + chunk
    for _step in 0..1024 {
      if waiting_data {
        if buf.len < cur_bytes + 2 {
          break
        } else if buf.byte(cur_bytes) != 13 || buf.byte(cur_bytes + 1) != 10 {
          emit reply("CLIENT_ERROR bad data chunk\r\n")
          buf = ""
          waiting_data = false
          break
        } else {
          val = buf.slice(0, cur_bytes)
          buf = buf.slice(cur_bytes + 2)
          waiting_data = false
          total_cmds += 1

          if is_unsafe_key(cur_key) {
            emit reply("CLIENT_ERROR invalid key\r\n")
          } else if cur_cmd == "set" {
            store = store.set(cur_key, val)
            flags_map = flags_map.set(cur_key, cur_flags)
            emit reply("STORED\r\n")
          } else if cur_cmd == "add" {
            if store.has(cur_key) {
              emit reply("NOT_STORED\r\n")
            } else {
              store = store.set(cur_key, val)
              flags_map = flags_map.set(cur_key, cur_flags)
              emit reply("STORED\r\n")
            }
          } else if cur_cmd == "replace" {
            if !store.has(cur_key) {
              emit reply("NOT_STORED\r\n")
            } else {
              store = store.set(cur_key, val)
              flags_map = flags_map.set(cur_key, cur_flags)
              emit reply("STORED\r\n")
            }
          } else if cur_cmd == "append" {
            if !store.has(cur_key) {
              emit reply("NOT_STORED\r\n")
            } else {
              store = store.set(cur_key, str(store.get(cur_key)) + val)
              emit reply("STORED\r\n")
            }
          } else {
            emit reply("ERROR\r\n")
          }
        }
      } else {
        nl = buf.indexOf("\r\n")
        if nl < 0 {
          break
        } else {
          line = buf.slice(0, nl)
          buf = buf.slice(nl + 2)
          toks = split_spaces(line)
          if toks.len == 0 {
            emit reply("ERROR\r\n")
          } else {
            cmd = toks[0].lower()
            if cmd == "set" || cmd == "add" || cmd == "replace" || cmd == "append" {
              if toks.len < 5 {
                emit reply("CLIENT_ERROR bad command line\r\n")
              } else {
                sz = int(toks[4])
                if sz < 0 || sz > max_value_bytes {
                  emit reply("SERVER_ERROR object too large\r\n")
                } else {
                  cur_cmd = cmd
                  cur_key = toks[1]
                  cur_flags = int(toks[2])
                  cur_bytes = sz
                  waiting_data = true
                }
              }
            } else if cmd == "get" || cmd == "gets" {
              total_cmds += 1
              sb = str.builder(cap: 64)
              for i in 1..toks.len {
                k = toks[i]
                if !is_unsafe_key(k) && store.has(k) {
                  cmd_hits += 1
                  v = str(store.get(k))
                  fl = flags_map.has(k) ? int(flags_map.get(k)) : 0
                  sb.push("VALUE ")
                  sb.push(k)
                  sb.push(" ")
                  sb.push(str(fl))
                  sb.push(" ")
                  sb.push(str(v.len))
                  sb.push("\r\n")
                  sb.push(v)
                  sb.push("\r\n")
                } else {
                  cmd_misses += 1
                }
              }
              sb.push("END\r\n")
              emit reply(sb.str())
            } else if cmd == "delete" && toks.len >= 2 {
              total_cmds += 1
              k = toks[1]
              if !is_unsafe_key(k) && store.has(k) {
                _ = store.del(k)
                emit reply("DELETED\r\n")
              } else {
                emit reply("NOT_FOUND\r\n")
              }
            } else if (cmd == "incr" || cmd == "decr") && toks.len >= 3 {
              total_cmds += 1
              k = toks[1]
              delta = int(toks[2])
              if !is_unsafe_key(k) && store.has(k) {
                cur_s = str(store.get(k)).trim()
                if !is_digits(cur_s) {
                  emit reply("CLIENT_ERROR cannot increment or decrement non-numeric value\r\n")
                } else {
                  nv = cmd == "incr" ? int(cur_s) + delta : int(cur_s) - delta
                  if nv < 0 { nv = 0 }
                  store = store.set(k, str(nv))
                  emit reply(str(nv) + "\r\n")
                }
              } else {
                emit reply("NOT_FOUND\r\n")
              }
            } else if cmd == "flush_all" {
              total_cmds += 1
              store = map.new(cap: 64)
              flags_map = map.new(cap: 64)
              emit reply("OK\r\n")
            } else if cmd == "version" {
              total_cmds += 1
              emit reply("VERSION statescript-1.0\r\n")
            } else if cmd == "stats" {
              total_cmds += 1
              sb = str.builder(cap: 96)
              sb.push("STAT total_cmds ")
              sb.push(str(total_cmds))
              sb.push("\r\nSTAT get_hits ")
              sb.push(str(cmd_hits))
              sb.push("\r\nSTAT get_misses ")
              sb.push(str(cmd_misses))
              sb.push("\r\nEND\r\n")
              emit reply(sb.str())
            } else {
              emit reply("ERROR\r\n")
            }
          }
        }
      }
    }
  }
}

view stats: record = { total_cmds: total_cmds, hits: cmd_hits, misses: cmd_misses, keys: store.len }
