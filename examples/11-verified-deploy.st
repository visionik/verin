/// Formally verifiable deploy statechart with safety (`invariant` + `ensure`)
/// and liveness (`eventually`) clauses — verified exhaustively by `statescript verify`
/// and exportable 1:1 to Lean 4, TLA+, and Z3 SMT-LIB2.
var attempts = 0
var approved = false

// Safety: never deploy without approval!
invariant !(inState(deploying) && !approved)
// Contract: bounded retries
ensure attempts <= 3
// Liveness: every execution eventually reaches a clean terminal state (no livelock!)
eventually inState(done) || inState(aborted) || inState(timedOut)

state testing {
  on passed -> review
  on failed when attempts < 2 { attempts += 1 } -> backoff
  on failed when attempts >= 2 -> aborted
}

state backoff {
  after 30s -> testing
}

state review {
  on approve { approved = true } -> deploying
  on reject                      -> aborted
  after 24h                      -> timedOut
}

state deploying {
  on shipped -> done
  on error   -> aborted
}

final state done
final state aborted
final state timedOut
