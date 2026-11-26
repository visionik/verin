// Untrusted PR triage, taint declassification, fencing lease, and speculative fix race
use fs, git, web, sh, llm

input pr_num: int

// Strict RFC-style grammar to declassify an untrusted file path from a PR comment
grammar SafePath : abnf <<<abnf
  safe-path = 1*(ALPHA / DIGIT / "_" / "-") *("/" 1*(ALPHA / DIGIT / "." / "_" / "-"))
abnf>>>

state claim_and_triage {
  // Fencing-token reservation so two agent sessions never edit the same PR concurrently
  invoke lock = Reserve("pr:" + str(pr_num), { idle: 20m, max_age: 2h })
  on lock.acquired(ticket) -> fix_race(ticket)
  on lock.busy(holder)     -> skipped("held by " + holder)
}

state fix_race(ticket: int) {
  pr = web.get("https://api.github.com/repos/acme/api/pulls/" + str(pr_num))?.json
  target = validate(pr.mentioned_file, SafePath)?

  // Hard WASM-enforced time, instruction fuel, and LLM cost cap
  within { time: 4m, fuel: 50M, cost: $0.35 } {
    candidates = [ "minimal", "refactor" ]
      | par(style => sandbox {
          patch = llm.ask(<<<$prompt
            Fix the bug in ${target} using a ${style} approach.
          prompt>>>, as: PatchSchema)?

          fs.edit(target, patch.old, patch.new)
          test = try $`npm test`
          return { style, ok: test.ok, patch, tail: test.tail(15) }
        })

    winner = candidates | ok | where(.ok) | take(1)
    if winner.len == 0 { -> escalate(candidates | ok | select(.style, .tail)) }

    transact {
      fs.edit(target, winner[0].patch.old, winner[0].patch.new)
      $`npm test`?
      git.commit([target], "fix: resolve PR #" + str(pr_num), { fence: ticket })?
    }
    -> done({ pr: pr_num, style: winner[0].style })
  }

  on budget_exceeded(kind) -> escalate("budget exceeded: " + kind)
}

final state done(out)
final state skipped(why)
final state escalate(info)
