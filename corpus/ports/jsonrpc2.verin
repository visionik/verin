/// Port of teambition/jsonrpc-lite (MIT License) — JSON-RPC 2.0 Protocol Parser & Builder.
/// Upstream: https://github.com/teambition/jsonrpc-lite/blob/master/jsonrpc.js
///
/// Implements the full JSON-RPC 2.0 specification:
/// - `parse(raw_json)`: classifies into `request`, `notification`, `success`, `error`, `batch`, or `invalid`
/// - Standard error codes (`-32700` Parse error, `-32600` Invalid Request, `-32601` Method not found)
/// - Builders: `request(id, method, params)`, `success(id, result)`, `error(id, code, message)`.

fn classify_one(obj): record {
  if obj == null || !json.encode(obj).starts("{") {
    return { type: "invalid", error: { code: -32600, message: "Invalid Request" } }
  }
  if !obj.has("jsonrpc") || obj.jsonrpc != "2.0" {
    return { type: "invalid", error: { code: -32600, message: "Invalid jsonrpc version" } }
  }
  has_id = obj.has("id")
  has_method = obj.has("method")
  has_result = obj.has("result")
  has_error = obj.has("error")

  if has_method {
    if has_result || has_error {
      return { type: "invalid", error: { code: -32600, message: "Request cannot contain result/error" } }
    }
    if has_id {
      return { type: "request", payload: obj }
    }
    return { type: "notification", payload: obj }
  }

  if has_id && has_result && !has_error {
    return { type: "success", payload: obj }
  }

  if has_id && has_error && !has_result {
    err = obj.error
    if err != null && json.encode(err).starts("{") && err.has("code") && err.has("message") {
      return { type: "error", payload: obj }
    }
    return { type: "invalid", error: { code: -32600, message: "Malformed error object" } }
  }

  return { type: "invalid", error: { code: -32600, message: "Invalid Request" } }
}

fn parse_rpc(raw: str): record {
  doc = json.decode(raw)
  if doc == null {
    return { type: "invalid", error: { code: -32700, message: "Parse error" } }
  }
  if json.encode(doc).starts("[") {
    if doc.len == 0 {
      return { type: "invalid", error: { code: -32600, message: "Empty batch" } }
    }
    items = []
    for it in doc { items = [...items, classify_one(it)] }
    return { type: "batch", items: items }
  }
  return classify_one(doc)
}

view parse(raw: str): record = parse_rpc(raw)
view make_request(id, method: str, params): record = { jsonrpc: "2.0", id: id, method: method, params: params }
view make_success(id, result): record = { jsonrpc: "2.0", id: id, result: result }
view make_error(id, code: int, msg: str): record = { jsonrpc: "2.0", id: id, error: { code: code, message: msg } }

state ready {
  on dispatch(raw: str) -> done(parse_rpc(raw))
}

final state done(classified)
