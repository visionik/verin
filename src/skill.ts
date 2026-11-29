/**
 * Compact ~1,000-token Agent Primer for Verin (`verin skill`).
 * Combines The 5 Laws, compact EBNF grammar, capability/pipe cheat sheet,
 * 3 canonical examples, and top gotchas so any LLM writes valid Verin on turn 1.
 */
export const AGENT_PRIMER = `# Verin Primer (~1200 tokens)
\`.verin\` -> \`.wasm\` or Full-LTO native (\`--target wasm|llvm|native\`, \`--mode safe|fast\`). Check in 5ms: \`verin check <f.verin> --json\`.

## 5 Laws & Semantics
1. \`{...}\` = blocks & JSON records (\`{a: 1}\`), NEVER directive config.
2. \`(...)\` = args, \`key: val\` options, & policy overrides (\`fast(max: 10)\`).
3. \`:\` = types, dialects, contracts (\`x: int\`, \`fn f(n: int): int\`, \`view v: int\`, \`grammar G : abnf\`, \`machine M : Gw\`).
4. \`->\` = state transitions ONLY (\`-> review\`, \`after 24h -> timedOut\`).
5. \`under\` = monotonic compile-time \`policy\` (inner \`under\` only tightens budgets/caps).
- Top-level stmts = Level-1 script; top-level \`state\`s = Level-2 durable statechart. \`var x = 0\` persists in snapshots; bare \`x = 0\` is local.
- Raw blocks: \`<<<tag ... tag>>>\` (raw, dedented) & \`<<<$tag ... tag>>>\` (\`\${expr}\`). In \`|\` pipes, \`.\` = current item.

## Compact EBNF
\`\`\`ebnf
program = { use | policy | trait | contract | frame | grammar | fn | view | input | secret
          | var | invariant | eventually | accepts | emits | migrate | state | machine | protocol | flow | test | stmt } ;
use     = "use" ( cap { "," cap } | mod_path [ "as" ident ] ) ;
policy  = "policy" ident "=" pref { "," pref } ;
pref    = dotted [ "(" [ [ ident ":" ] ( dur | size | num"x" | num"%" | expr ) { "," ... } ] ")" ] ;
fn      = "fn" ident "(" [ params ] ")" [ ":" type ] ( "=" expr | block ) ;
view    = "view" ident [ "(" [ params ] ")" ] [ ":" type ] ( "=" expr | block ) ;
trait   = "trait" ident "{" program "}" ; (* has TraitA, TraitB *)
contract= "contract" ident "{" { "accepts" sigs | "emits" sigs | "view" ident [":" type] } "}" ;
frame   = "frame" ident [ "(" pargs ")" | "under" pref ] "{" { ident ":" ftype [","] } "}" ;
grammar = "grammar" ident ":" ("abnf"|"ebnf") [ "(" pargs ")" | "under" pref ] raw ;
state   = [ "final" ] "state" ident [ "(" params ")" ] [ "under" pref ] [ "{" { entry | exit | var | child_run | region | on | timer | stmt } "}" ] ;
child_run="run" ident [ "(" args ")" ] [ "{" { on } "}" ] ;
region  = ("parallel"|"race") "{" { ident ( "=" "run" ident ["(" args ")"] | "{" program "}" ) } "}" [ "{" { on | timer } "}" ] ;
on      = "on" ( ident | "_" ) [ "(" idents ")" ] [ "when" expr ] [ "under" pref ] ( block [ "->" target ] | "->" target ) ;
timer   = ( "after" | "every" ) dur [ "when" expr ] ( block [ "->" target ] | "->" target ) ;
repeat  = "repeat" block [ "else" ( "->" target | block ) ] ;
retry   = "retry" [ "(" mixed_args ")" ] [ "under" pref ] [ "->" target | "else" ( "->" target | block ) ] ;
under_e = "under" pref { "," pref } block ;
try_e   = "try" ( block | unary ) ; (* postfix "?" propagates { ok: false } *)
flow    = "flow" ident [ "(" flow_params ")" ] "{" { node | port verb port [ "under" pref ] } "}" ;
\`\`\`

## Policies, Capabilities, Methods & Pipes
- **Policies:** \`budget(fuel:, calls:, time:)\`, \`retry(after:, backoff:, cap:, jitter:, max:)\`, \`caps(fs: "ro"|"none", web: [...])\`, \`channel(buffer:, overflow:)\`, \`concurrency(limit:)\`, \`flags(k: v)\`, \`seed(n)\`, \`cwd(dir)\`, \`grammar(max_bytes:)\`, \`frame(max_bytes:)\`.
- **Caps (\`use\` line 1):** \`fs\` (read, read.stream, write, edit, glob, list, exists, stat, mkdir, remove, append), \`web\` (get, get.stream, post, put, patch, delete), \`sh\` (\`$\`cmd\`\`), \`sql\` (exec/query/one), \`kv\` (get/set/del/has/keys/incr), \`git\` (status/diff/log/branch/sha), \`clock\` (now/iso), \`rand\` (int/float/uuid), \`flags\` (bool/str/int/live), \`pty\` (write/writeln).
- **Built-in:** \`json\` (encode/decode), \`data\` (csv/ndjson), \`math\` (abs/min/max/band/bor/bxor/bshl/bshr), \`bytes\`, \`map\` (new/lru), \`bitset\`, \`glob\`, \`path\`, \`ip\`, \`crypto\`, \`inState(s)\`.
- **Methods:** \`.len\`, \`.starts(p)\`, \`.ends(s)\`, \`.has(x)\`, \`.indexOf(s)\`, \`.slice(a,b)\`, \`.split(s)\`, \`.trim()\`, \`.lower()\`, \`.upper()\`; immutable records: \`r = r.set(k, v)\`.
- **Pipes (\`|\`):** \`where\`, \`map\` (pass \`.\`, e.g. \`map(fs.read(.))\`), \`par\`, \`select\`, \`sort\`, \`group\`, \`tally\`, \`take\`, \`takeWhile\`, \`dropWhile\`, \`find\`, \`any\`, \`all\`, \`sum\`, \`min\`, \`max\`, \`flat\`, \`chunk\`, \`reverse\`, \`lines\`, \`parse\`, \`crlf\`, \`len\`.
- **Concurrency & Match:** \`parallel { a = e1; b = e2 }\`, \`race { ... }\`, \`match xs { [] => ...; [h, ...t] -> s }\`.

## 3 Canonical Examples
\`\`\`verin
// 1. Level-1 Agent Script
use fs
policy audit = budget(fuel: 50000, calls: 200, time: 5s), caps(fs: "ro")
return under audit { fs.glob("src/**/*.ts") | map(fs.read(.)) | where(.lines > 100) | select("path", "lines") | take(5) }
\`\`\`
\`\`\`verin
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
  out = transact { slot = web.post("https://api.example/slots", {})?; unwind web.delete("https://api.example/slots/" + slot.json.id); $\`./rollout.sh\`? }
  if out.ok { -> done } else { -> aborted }
}
final state done
final state aborted
\`\`\`
\`\`\`verin
// 3. Composed Machine (trait/has, contract, view)
trait Cancellable { on cancel(why) -> cancelled(why); final state cancelled(why) }
contract Gateway { accepts charge(n: int); emits paid(n: int); view ok: bool }
machine Stripe : Gateway { has Cancellable; view ok: bool = true; state ready { on charge(n) { emit paid(n) } } }
\`\`\`

## Top Gotchas
1. No \`while\`, \`let\`, \`const\` inside fns, \`function\`, \`===\`, or \`&\`/\`^\` — use \`repeat { ...; until c }\`, \`for i in 0..n\`, \`x = 1\`, \`==\`/\`!=\`, \`math.band/bor/bxor/bshl/bshr\`.
2. \`use\` on line 1; types use \`:\` (never \`->\`); \`view\`s are pure; no \`"str"+int\` (use \`str(n)\`/\`"\${n}"\`).
3. Never \`.startsWith\`/\`.endsWith\`/\`.includes\`/\`.contains\`/\`json.parse\` — use \`.starts\`/\`.ends\`/\`.has\`/\`json.decode\`; records: \`r = r.set(k, v)\`.
`;

export function getAgentPrimer(): string {
  return AGENT_PRIMER;
}
