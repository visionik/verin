// Accretive-style paired A/B benchmark + CI tombstone tamper-guard
use fs, git, sh

// 1. Run paired A/B arms across a task suite with zero workspace leakage
tasks = fs.read("bench/tasks.jsonl")? | lines | json

pairs = tasks | par(t => {
  base = sandbox { $`./harness --task ${t.id} --profile baseline`? | json }
  cand = sandbox { $`./harness --task ${t.id} --profile +fast_cache`? | json }
  return {
    id: t.id,
    pass_ok: cand.passed >= base.passed,
    delta_ms: cand.ms - base.ms,
    delta_tok: cand.tokens - base.tokens
  }
}, limit: 4)

// 2. Tamper-guard: verify no dilutive tombstones were altered vs origin/main
base_reg = git.show("origin/main", "accretive.json")? | json
curr_reg = fs.read("accretive.json")? | json

tampered = base_reg
  | where(.status == "dilutive")
  | where(b => curr_reg[b.id] != b)
  | select(.id)

// 3. Scan for stale `banked` flag branches using inline raw regex
stale = curr_reg
  | where(.status == "banked")
  | par(b => ({ id: b.id, hits: fs.grep(<<<re flags\. re>>> + b.id, "src/**") }))
  | ok
  | where(.hits.len > 0)

return {
  bench: pairs | ok | tally(.pass_ok, .delta_ms),
  ci_ok: tampered.len == 0 && stale.len == 0,
  tampered,
  stale
}
