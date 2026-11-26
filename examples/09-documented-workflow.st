/// Feature-flagged durable release workflow with OpenTelemetry metrics,
/// inline virtual-clock tests, and executable doctests.
///
/// ```statescript
/// use pty
/// pty.write("doctest ok\n")
/// return 42
/// ```
use pty, flags, telemetry

/// Repository slug to deploy.
input repo: str = "visionik/statescript"
/// Target commit SHA.
input sha: str = "abc123"

/// Number of execution attempts so far.
var attempts = 0
/// Sensitive token redacted automatically from OTel telemetry.
sealed var internal_secret = "never-log-me"

/// Binary telemetry packet layout (rendered to ASCII bit diagram by `statescript doc`).
frame MetricFrame {
  version: u4,
  kind: u4,
  flags: u8,
  seq: u16be,
  len: u16be,
  payload: bytes[len],
}

/// Evaluates the sticky OpenFeature/Accretive flag and routes to v2 or v1 planner.
state plan {
  attempts += 1
  telemetry.count("plan.attempts", 1, { repo, internal_secret })
  use_v2 = flags.bool("planner_v2", false)
  if use_v2 {
    pty.writeln("[plan] using v2 fast planner")
    -> review("v2")
  }
  pty.writeln("[plan] using v1 standard planner")
  -> backoff("waiting for v1 window")
}

/// Waits 30s before retrying planning (instant in virtual-clock tests).
state backoff(reason: str) {
  after 30s -> review("v1")
}

/// Human review gate awaiting approve(by) or reject(why).
state review(planner: str) {
  on approve(by) -> done({ repo, sha, planner, by, attempts })
  on reject(why) -> aborted(why)
  after 24h      -> timed_out
}

/// Successful completion state.
final state done(result)
/// Aborted by reviewer.
final state aborted(reason)
/// Timed out awaiting review.
final state timed_out

test "v1 path waits 30s, refuses illegal move, and completes on approve" {
  run = start { repo: "acme/api", sha: "deadbeef" } with {
    flags: { planner_v2: false }
  }
  assert run.state == "backoff"
  run.advance(30s)
  assert run.state == "review"

  bad = run.send(force_ship)
  assert !bad.ok
  assert bad.allowed.has("approve")

  run.send(approve("alice"))
  assert run.state == "done"
  assert run.output.planner == "v1"
  assert run.output.by == "alice"
}

test "v2 flag skips backoff straight to review" {
  run = start { repo: "acme/api", sha: "cafebabe" } with {
    flags: { planner_v2: true }
  }
  assert run.state == "review"
  run.send(approve("bob"))
  assert run.state == "done"
  assert run.output.planner == "v2"
}
