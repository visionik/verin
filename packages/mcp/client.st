/// Model Context Protocol (MCP) JSON-RPC 2.0 pure Sans-I/O client package.
/// Import with `use mcp/client` for request builders or run `McpClient` over stdio.

fn initRequest(id: int, clientName: str = "statescript", protocolVersion: str = "2024-11-05"): str {
  json.encode({
    jsonrpc: "2.0",
    id: id,
    method: "initialize",
    params: {
      protocolVersion: protocolVersion,
      capabilities: {},
      clientInfo: { name: clientName, version: "0.2.0" },
    },
  })
}

fn initializedNotification(): str {
  json.encode({
    jsonrpc: "2.0",
    method: "notifications/initialized",
  })
}

fn listToolsRequest(id: int): str {
  json.encode({
    jsonrpc: "2.0",
    id: id,
    method: "tools/list",
    params: {},
  })
}

fn callToolRequest(id: int, name: str, args): str {
  json.encode({
    jsonrpc: "2.0",
    id: id,
    method: "tools/call",
    params: { name: name, arguments: args },
  })
}

protocol McpClient {
  accepts started, msg(line), listTools, callTool(name, args), shutdown, exited(code)
  emits send(line), ready(serverInfo), toolsListed(tools), toolResult(res), protocolError(err), done(code)

  var nextId = 1
  var pendingId = 0
  var initialized = false

  view isReady: bool = initialized

  // Safety invariant: never execute a tool call before MCP handshake completes!
  invariant !(inState(callingTool) && !initialized)

  state booting {
    on started {
      pendingId = nextId
      nextId += 1
      emit send(initRequest(pendingId))
    } -> initializing
    on msg(line) { postpone }
    on listTools { postpone }
    on callTool(name, args) { postpone }
    on shutdown -> closed(0)
    on exited(code) -> closed(code)
  }

  state initializing {
    on msg(line) {
      m = json.decode(line)
      match m {
        { id, result } when id == pendingId => {
          initialized = true
          emit send(initializedNotification())
          emit ready(result)
          -> idle
        }
        { id, error } when id == pendingId => {
          emit protocolError(error)
          -> closed(1)
        }
        _ => { }
      }
    }
    on started { }
    on listTools { postpone }
    on callTool(name, args) { postpone }
    on shutdown -> closed(0)
    on exited(code) -> closed(code)
  }

  state idle {
    on listTools {
      pendingId = nextId
      nextId += 1
      emit send(listToolsRequest(pendingId))
    } -> listingTools
    on callTool(name, args) {
      pendingId = nextId
      nextId += 1
      emit send(callToolRequest(pendingId, name, args))
    } -> callingTool
    on msg(line) { }
    on started { }
    on shutdown -> closed(0)
    on exited(code) -> closed(code)
  }

  state listingTools {
    on msg(line) {
      m = json.decode(line)
      match m {
        { id, result } when id == pendingId => {
          emit toolsListed(result)
          -> idle
        }
        { id, error } when id == pendingId => {
          emit protocolError(error)
          -> idle
        }
        _ => { }
      }
    }
    on started { }
    on listTools { postpone }
    on callTool(name, args) { postpone }
    on shutdown -> closed(0)
    on exited(code) -> closed(code)
  }

  state callingTool {
    on msg(line) {
      m = json.decode(line)
      match m {
        { id, result } when id == pendingId => {
          emit toolResult(result)
          -> idle
        }
        { id, error } when id == pendingId => {
          emit protocolError(error)
          -> idle
        }
        _ => { }
      }
    }
    on started { }
    on listTools { postpone }
    on callTool(name, args) { postpone }
    on shutdown -> closed(0)
    on exited(code) -> closed(code)
  }

  final state closed(code) {
    entry { emit done(code) }
  }
}
