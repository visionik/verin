/// Agent Client Protocol (ACP) Client Package for StateScript.
/// Import in any `.st` file with: `use acp/client`
///
/// Implements JSON-RPC 2.0 message builders/parsers AND a Sans-I/O `protocol AcpClient`
/// statechart handling `initialize` -> `session/new` -> `session/prompt` -> streaming
/// `session/update` chunks -> `session/request_permission` sign-offs -> clean shutdown.

fn initRequest(id: int, clientName: str = "statescript") -> str {
  json.encode({
    jsonrpc: "2.0",
    id: id,
    method: "initialize",
    params: {
      protocolVersion: 1,
      clientInfo: { name: clientName, version: "0.2.0" },
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
    },
  })
}

fn newSessionRequest(id: int, cwd: str = ".") -> str {
  json.encode({
    jsonrpc: "2.0",
    id: id,
    method: "session/new",
    params: { cwd: cwd, mcpServers: [] },
  })
}

fn promptRequest(id: int, sessionId: str, text: str) -> str {
  json.encode({
    jsonrpc: "2.0",
    id: id,
    method: "session/prompt",
    params: {
      sessionId: sessionId,
      prompt: [{ type: "text", text: text }],
    },
  })
}

fn cancelNotification(sessionId: str) -> str {
  json.encode({
    jsonrpc: "2.0",
    method: "session/cancel",
    params: { sessionId: sessionId },
  })
}

fn permissionResponse(id: int, optionId: str) -> str {
  json.encode({
    jsonrpc: "2.0",
    id: id,
    result: { outcome: { outcome: "selected", optionId: optionId } },
  })
}

fn parseAcpLine(line: str) {
  msg = try json.decode(line)
  if msg.ok == false {
    return { kind: "invalid", raw: line }
  }
  if msg.method == "session/update" {
    return { kind: "update", params: msg.params }
  }
  if msg.method == "session/request_permission" {
    return { kind: "permission", id: msg.id, params: msg.params }
  }
  if msg.error != null {
    return { kind: "error", id: msg.id, error: msg.error }
  }
  if msg.result != null {
    return { kind: "result", id: msg.id, result: msg.result }
  }
  return { kind: "other", msg: msg }
}

/// Sans-I/O ACP client protocol compiled to `.wasm`.
/// Drive over stdio with `runStdioProtocol(...)`, or verify exhaustively with `statescript verify`.
protocol AcpClient {
  input cwd: str = "."
  input clientName: str = "statescript"

  accept started, msg(line), prompt(text), approve(optionId), cancel, shutdown, exited(code)
  emits send(line), ready(sessionId), chunk(text), permissionNeeded(req), promptDone(res), error(msg)

  var nextId = 1
  var pendingId = 0
  var sessionId = ""
  var pendingPermId = 0
  var lastText = ""

  // Safety invariant: never send a prompt or enter idle/prompting without a negotiated sessionId!
  invariant !(inState(prompting) && sessionId == "")

  state initializing {
    on started {
      pendingId = nextId
      nextId += 1
      emit send(initRequest(pendingId, clientName))
    }

    on msg(line) {
      parsed = parseAcpLine(line)
      match parsed {
        { kind: "result", id } when id == pendingId => {
          pendingId = nextId
          nextId += 1
          emit send(newSessionRequest(pendingId, cwd))
          -> creatingSession
        }
        { kind: "error", error } => {
          emit error(error)
          -> failed
        }
        _ => { }
      }
    }

    on prompt(text) { postpone }
    on approve(optionId) { }
    on cancel -> closed
    on shutdown -> closed
    on exited(code) -> failed
    after 15s { emit error("ACP initialize timed out") } -> failed
  }

  state creatingSession {
    on msg(line) {
      parsed = parseAcpLine(line)
      match parsed {
        { kind: "result", id, result } when id == pendingId => {
          sessionId = result.sessionId
          emit ready(sessionId)
          -> idle
        }
        { kind: "error", error } => {
          emit error(error)
          -> failed
        }
        _ => { }
      }
    }

    on started { }
    on prompt(text) { postpone }
    on approve(optionId) { }
    on cancel -> closed
    on shutdown -> closed
    on exited(code) -> failed
    after 15s { emit error("ACP session/new timed out") } -> failed
  }

  state idle {
    on prompt(text) {
      lastText = ""
      pendingId = nextId
      nextId += 1
      emit send(promptRequest(pendingId, sessionId, text))
      -> prompting
    }

    on msg(line) { }
    on started { }
    on approve(optionId) { }
    on cancel { }
    on shutdown -> closed
    on exited(code) -> closed
  }

  state prompting {
    on msg(line) {
      parsed = parseAcpLine(line)
      match parsed {
        { kind: "update", params } => {
          text = params.update.content.text
          if text != null {
            lastText = lastText + text
            emit chunk(text)
          }
        }
        { kind: "permission", id, params } => {
          pendingPermId = id
          emit permissionNeeded({ id: id, params: params })
          -> awaitingPermission
        }
        { kind: "result", id, result } when id == pendingId => {
          emit promptDone({ stopReason: result.stopReason, text: lastText })
          -> idle
        }
        { kind: "error", error } => {
          emit error(error)
          -> idle
        }
        _ => { }
      }
    }

    on cancel {
      emit send(cancelNotification(sessionId))
      -> idle
    }

    on started { }
    on prompt(text) { postpone }
    on approve(optionId) { }
    on shutdown -> closed
    on exited(code) -> failed
  }

  state awaitingPermission {
    on approve(optionId) {
      emit send(permissionResponse(pendingPermId, optionId))
      pendingPermId = 0
      -> prompting
    }

    on cancel {
      emit send(cancelNotification(sessionId))
      pendingPermId = 0
      -> idle
    }

    on msg(line) { postpone }
    on started { }
    on prompt(text) { postpone }
    on shutdown -> closed
    on exited(code) -> failed
  }

  final state closed
  final state failed
}
