/**
 * Compact ~1,000-token Agent Primer for StateScript (`statescript skill`).
 * Combines The 5 Laws, compact EBNF grammar, capability/pipe cheat sheet,
 * 3 canonical examples, and top gotchas so any LLM writes valid StateScript on turn 1.
 */
export const AGENT_PRIMER = `# StateScript Primer (~1000 tokens)
\`.st\` -> \`.wasm\` or Full-LTO native (\`--target wasm|llvm|native\`, \`--mode safe|fast\`). Check in 5ms: \`statescript check <f.st> --json\`.

## 5 Laws & Semantics
1. \`{...}\` = code/decl blocks & JSON records (\`{a: 1}\`), NEVER directive config.
2. \`(...)\` = args, inline \`key: val\` options, & policy overrides (\`fast(max: 10)\`).
3. \`:\` = types, dialects, contracts (\`x: int\`, \`fn f(n: int): int\`, \`view v: int\`, \`grammar G : abnf\`, \`machine M : Gw\`).
4. \`->\` = state transitions ONLY (\`-> review\`, \`after 24h -> timedOut\`).
5. \`under\` = apply compile-time \`policy\` monotonically (inner \`under\` only tightens budgets/caps).
- Top-level stmts = Level-1 script; top-level \`state\`s = Level-2 durable statechart.
- \`var x = 0\` persists in JSON snapshots; bare \`x = 0\` is local. No \`while\` (use \`for i in 0..n\`, \`|\` pipes, or \`repeat { ...; until cond; retry(...) }\`).
- Raw blocks: \`<<<tag ... tag>>>\` (raw, auto-dedented) & \`<<<$tag ... tag>>>\` (with \`\${expr}\`). In \`|\` pipes, \`.\` = current item.

## Compact EBNF
\`\`\`ebnf
program    = { use | policy | trait | contract | frame | grammar | fn | view | input | secret
               | var | invariant | eventually | accepts | emits | migrate | state | machine | protocol | flow | test | stmt } ;
use        = "use" ( cap { "," cap } | mod_path [ "as" ident ] ) ;
policy     = "policy" ident "=" pref { "," pref } ;
pref       = dotted [ "(" [ [ ident ":" ] ( dur | size | num"x" | num"%" | expr ) { "," ... } ] ")" ] ;
fn         = "fn" ident "(" [ params ] ")" [ ":" type ] ( "=" expr | block ) ;
view       = "view" ident [ "(" [ params ] ")" ] [ ":" type ] ( "=" expr | block ) ;
trait      = "trait" ident "{" program "}" ;  (* attach via: has TraitA, TraitB *)
contract   = "contract" ident "{" { "accepts" sigs | "emits" sigs | "view" ident [":" type] } "}" ;
frame      = "frame" ident [ "(" pargs ")" | "under" pref ] "{" { ident ":" ftype [","] } "}" ;
grammar    = "grammar" ident ":" ("abnf"|"ebnf") [ "(" pargs ")" | "under" pref ] raw ;
state      = [ "final" ] "state" ident [ "(" params ")" ] [ "under" pref ] [ "{" { entry | exit | var | child_run | region | on | timer | stmt } "}" ] ;
child_run  = "run" ident [ "(" args ")" ] [ "{" { on } "}" ] ;
region     = ("parallel"|"race") "{" { ident ( "=" "run" ident ["(" args ")"] | "{" program "}" ) } "}" [ "{" { on | timer } "}" ] ;
on         = "on" ( ident | "_" ) [ "(" idents ")" ] [ "when" expr ] [ "under" pref ] ( block [ "->" target ] | "->" target ) ;
timer      = ( "after" | "every" ) dur [ "when" expr ] ( block [ "->" target ] | "->" target ) ;
repeat     = "repeat" block [ "else" ( "->" target | block ) ] ;
retry      = "retry" [ "(" mixed_args ")" ] [ "under" pref ] [ "->" target | "else" ( "->" target | block ) ] ;
under_expr = "under" pref { "," pref } block ;
try_expr   = "try" ( block | unary ) ;  (* postfix "?" propagates { ok: false } in transact/try/fn *)
flow       = "flow" ident [ "(" flow_params ")" ] "{" { node | port verb port [ "under" pref ] } "}" ;
\`\`\`

## Policies, Capabilities & Pipes
- **Policies:** \`budget(fuel:, calls:, time:)\`, \`retry(after:, backoff:, cap:, jitter:, max:)\`, \`caps(fs: "ro"|"none", web: [...])\`, \`channel(buffer:, overflow: "block"|"drop_oldest"|"drop_newest")\`, \`concurrency(limit:)\`, \`flags(k: v)\`, \`seed(n)\`, \`cwd(dir)\`, \`grammar(max_bytes:)\`, \`frame(max_bytes:)\`.
- **Caps (\`use\` line 1):** \`fs\` (read/stream, write, edit, glob, list, exists, stat, mkdir, remove, append), \`web\` (get/stream, post, put, patch, delete; SSRF-safe), \`sh\` (\`$\`cmd\`\`), \`sql\` (exec, query, one), \`kv\` (get, set, del, has, keys, incr), \`git\` (status, diff, log, branch, sha), \`clock\` (now, iso), \`rand\` (int, float, uuid), \`flags\` (bool, str, int, live), \`pty\` (write, writeln).
- **Built-in:** \`json\`, \`data\`, \`math\`, \`bytes\`, \`map\` (new/lru), \`bitset\`, \`glob\`, \`path\`, \`ip\`, \`crypto\` (blake3/sha256/hmac/aead/ed25519/x25519/hkdf/scrypt), \`inState(s)\`.
- **Pipes (\`|\`):** \`where\`, \`map\`, \`par\`, \`select\`, \`sort\`, \`group\`, \`tally\`, \`take\`, \`takeWhile\`, \`dropWhile\`, \`find\`, \`any\`, \`all\`, \`sum\`, \`min\`, \`max\`, \`flat\`, \`chunk\`, \`reverse\`, \`lines\`, \`parse\`, \`parse.prefix\`, \`crlf\`, \`len\`.
- **Concurrency & Match:** \`parallel { a = e1; b = e2 }\`, \`race { ... }\`, \`match xs { [] => ...; [h, ...t] -> s }\` (race-free).

## 3 Canonical Examples
\`\`\`statescript
// 1. Level-1 Agent Script
use fs
policy audit = budget(fuel: 50000, calls: 200, time: 5s), caps(fs: "ro")
return under audit { fs.glob("src/**/*.ts") | map(fs.read) | where(.lines > 100) | select("path", "lines") | take(5) }
\`\`\`
\`\`\`statescript
// 2. Verified Durable Statechart
use fs, sh, web
policy ciRetry = retry(after: 5s, backoff: 2x, cap: 30s, jitter: 20%, max: 3)
var approved = false
view canShip: bool = approved
invariant !(inState(deploying) && !canShip)
eventually inState(done) || inState(aborted)
state testing {
  repeat { r = try $\`npm test\`; until r.ok; retry under ciRetry } else -> aborted
  -> review
}
state review { on approve { approved = true } -> deploying; on reject -> aborted }
state deploying {
  out = transact { slot = web.post("https://api.example/slots", {})?; errdefer web.delete("https://api.example/slots/" + slot.json.id); $\`./rollout.sh\`? }
  if out.ok { -> done } else { -> aborted }
}
final state done
final state aborted
\`\`\`
\`\`\`statescript
// 3. Composed Machine (trait/has, contract, view)
trait Cancellable { on cancel(why) -> cancelled(why); final state cancelled(why) }
contract Gateway { accepts charge(n: int); emits paid(n: int); view ok: bool }
machine Stripe : Gateway { has Cancellable; view ok: bool = true; state ready { on charge(n) { emit paid(n) } } }
\`\`\`

## Top 5 Gotchas
1. No \`while\` — use \`repeat { ...; until cond; retry(...) }\` or \`for i in 0..n\`.
2. Declare \`use\` on line 1 for every capability.
3. Types use \`:\`, NEVER \`->\` (\`fn add(a: int, b: int): int = a + b\`).
4. No implicit \`"str" + int\` — use \`str(n)\` or \`"\${n}"\`.
5. \`view\`s are pure read-only — mutate state only in \`on\` handlers.
`;

export function getAgentPrimer(): string {
  return AGENT_PRIMER;
}
