/// Reusable durable Slack human-approval sub-machine.
/// Host inside any parent workflow via:
///   state review {
///     run SlackApproval("#releases", "Ship v2.0") {
///       on approved(by) -> deploying(by)
///       on rejected(why) -> aborted(why)
///       on timedOut      -> timedOut
///     }
///   }
use web

policy slackRetry = retry(after: 2s, backoff: 2x, cap: 30s, jitter: 20%, max: 3)

machine SlackApproval(channel: str, summary: str, webhookUrl: str = "") {
  var posted = false
  var approver = ""

  view isPending: bool = inState(waiting)

  // Safety & liveness guarantees verified by `statescript verify`
  invariant !(inState(approved) && approver == "")
  eventually inState(approved) || inState(rejected) || inState(timedOut) || inState(notifyFailed)

  state notifying {
    if webhookUrl == "" {
      posted = true
      -> waiting
    }
    repeat {
      res = try web.post(webhookUrl, { channel: channel, text: summary })
      until res.ok
      retry under slackRetry
    } else -> notifyFailed
    posted = true
    -> waiting
  }

  state waiting {
    on approve(by) {
      approver = by
    } -> approved(by)
    on reject(why) -> rejected(why)
    after 24h      -> timedOut
  }

  final state approved(by)
  final state rejected(why)
  final state timedOut
  final state notifyFailed
}
