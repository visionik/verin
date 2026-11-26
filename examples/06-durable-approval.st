// Runnable v0.1 durable approval statechart (try with `statescript run --snapshot`)
use pty

input repo: str = "visionik/statescript"
input sha: str = "a1b2c3d"
var attempts = 0

state testing {
  attempts += 1
  pty.writeln("[testing] attempt #${attempts} for ${repo}@${sha}")
  if attempts < 2 {
    -> backoff("flaky network on attempt 1")
  }
  -> review(42)
}

state backoff(last_err: str) {
  entry { pty.writeln("[backoff] waiting 30s after: ${last_err}") }
  after 30s -> testing
}

state review(passed: int) {
  var reviewer = ""
  entry { pty.writeln("[review] ${passed} tests passed — awaiting approve(by) or reject(why)") }
  exit  { pty.writeln("[review] leaving review (reviewer=${reviewer})") }

  on approve(by) { reviewer = by } -> deploying(by)
  on reject(why) -> aborted(why)
  after 24h      -> timed_out
}

state deploying(approved_by: str) {
  entry { pty.writeln("[deploying] shipping ${sha} approved by ${approved_by}") }
  -> done({ repo, sha, approved_by, attempts })
}

final state done(result)
final state aborted(reason)
final state timed_out
