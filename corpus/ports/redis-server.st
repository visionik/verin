/// Standalone In-Memory RESP2 Redis-Compatible Server Statechart (MIT License).
/// Inspired by NodeRedis/RESP2 wire specification (https://redis.io/docs/reference/protocol-spec/).
///
/// Full streaming Sans-I/O RESP2 command server:
/// - Parses fragmented `*N\r\n$L\r\n...\r\n` RESP2 array commands across arbitrary chunk splits
/// - Executes `PING`, `ECHO`, `SET`, `GET`, `DEL`, `EXISTS`, `INCR`, `DECR`, `LPUSH`, `LPOP`, `LLEN`, `DBSIZE`
/// - Isolates user keys with `"k:"` prefix (100% immune to `__proto__`/`constructor` collision)
/// - Enforces `key_count <= max_keys` and `max_buf_bytes` DoS safety invariants.

input max_keys: int = 10000
input max_buf_bytes: int = 65536

var buf = ""
var kv_store = {}
var list_store = {}
var key_count = 0
var commands_run = 0

invariant max_keys >= 1
invariant key_count >= 0
invariant key_count <= max_keys

fn resp_bulk(s: str): str {
  return "$" + str(s.len) + "\r\n" + s + "\r\n"
}

fn try_parse_resp_cmd(s: str): record {
  if !s.starts("*") { return { status: "err", error: "expected RESP array '*'" } }
  nl0 = s.indexOf("\r\n")
  if nl0 < 0 { return { status: "need" } }
  argc_s = s.slice(1, nl0)
  if !argc_s.matches("^[0-9]+$") { return { status: "err", error: "bad array count" } }
  argc = int(argc_s)
  if argc <= 0 || argc > 64 { return { status: "err", error: "invalid arg count" } }
  pos = nl0 + 2
  args = []
  for _i in 0..argc {
    if pos >= s.len { return { status: "need" } }
    if s.slice(pos, pos + 1) != "$" { return { status: "err", error: "expected bulk '$'" } }
    nl = s.indexOf("\r\n", pos)
    if nl < 0 { return { status: "need" } }
    len_s = s.slice(pos + 1, nl)
    if !len_s.matches("^[0-9]+$") { return { status: "err", error: "bad bulk len" } }
    blen = int(len_s)
    data_start = nl + 2
    if data_start + blen + 2 > s.len { return { status: "need" } }
    if s.slice(data_start + blen, data_start + blen + 2) != "\r\n" {
      return { status: "err", error: "missing bulk CRLF" }
    }
    args = [...args, s.slice(data_start, data_start + blen)]
    pos = data_start + blen + 2
  }
  return { status: "ok", args: args, consumed: pos }
}

state ready {
  on feed(chunk: str) {
    if buf.len + chunk.len > max_buf_bytes {
      buf = ""
      emit reply("-ERR buffer overflow\r\n")
    } else {
      buf = buf + chunk
      for _iter in 0..64 {
        if buf.len == 0 { break }
        parsed = try_parse_resp_cmd(buf)
        if parsed.status == "need" { break }
        if parsed.status == "err" {
          buf = ""
          emit reply("-ERR " + str(parsed.error) + "\r\n")
          break
        }
        buf = buf.slice(int(parsed.consumed))
        args = parsed.args
        cmd = str(args[0]).upper()
        commands_run += 1

        if cmd == "PING" {
          emit reply(args.len > 1 ? resp_bulk(str(args[1])) : "+PONG\r\n")
        } else if cmd == "ECHO" && args.len >= 2 {
          emit reply(resp_bulk(str(args[1])))
        } else if cmd == "SET" && args.len >= 3 {
          k = "k:" + str(args[1])
          is_new = !kv_store.has(k)
          if is_new && key_count >= max_keys {
            emit reply("-ERR OOM max_keys reached\r\n")
          } else {
            kv_store = kv_store.set(k, str(args[2]))
            if is_new { key_count += 1 }
            emit reply("+OK\r\n")
          }
        } else if cmd == "GET" && args.len >= 2 {
          k = "k:" + str(args[1])
          if kv_store.has(k) {
            emit reply(resp_bulk(str(kv_store[k])))
          } else {
            emit reply("$-1\r\n")
          }
        } else if cmd == "DEL" && args.len >= 2 {
          removed = 0
          for j in 1..args.len {
            k = "k:" + str(args[j])
            if kv_store.has(k) {
              kv_store = kv_store.del(k)
              key_count -= 1
              removed += 1
            }
          }
          emit reply(":" + str(removed) + "\r\n")
        } else if cmd == "EXISTS" && args.len >= 2 {
          k = "k:" + str(args[1])
          emit reply(kv_store.has(k) ? ":1\r\n" : ":0\r\n")
        } else if (cmd == "INCR" || cmd == "DECR") && args.len >= 2 {
          k = "k:" + str(args[1])
          cur = kv_store.has(k) ? int(kv_store[k]) : 0
          nxt = cmd == "INCR" ? cur + 1 : cur - 1
          is_new = !kv_store.has(k)
          if is_new && key_count >= max_keys {
            emit reply("-ERR OOM max_keys reached\r\n")
          } else {
            kv_store = kv_store.set(k, str(nxt))
            if is_new { key_count += 1 }
            emit reply(":" + str(nxt) + "\r\n")
          }
        } else if cmd == "LPUSH" && args.len >= 3 {
          lk = "l:" + str(args[1])
          cur_l = list_store.has(lk) ? list_store[lk] : []
          nxt_l = [str(args[2]), ...cur_l]
          list_store = list_store.set(lk, nxt_l)
          emit reply(":" + str(nxt_l.len) + "\r\n")
        } else if cmd == "LPOP" && args.len >= 2 {
          lk = "l:" + str(args[1])
          if list_store.has(lk) && list_store[lk].len > 0 {
            cur_l = list_store[lk]
            head = str(cur_l[0])
            list_store = list_store.set(lk, cur_l.slice(1))
            emit reply(resp_bulk(head))
          } else {
            emit reply("$-1\r\n")
          }
        } else if cmd == "DBSIZE" {
          emit reply(":" + str(key_count) + "\r\n")
        } else {
          emit reply("-ERR unknown command '" + cmd + "'\r\n")
        }
      }
    }
  }
}

view stats: record = { keys: key_count, commands: commands_run, buffered: buf.len }
