/**
 * Compact ~1,000-token Agent Primer for Verin (`verin skill`).
 * Combines The 5 Laws, compact EBNF grammar, capability/pipe cheat sheet,
 * 3 canonical examples, and top gotchas so any LLM writes valid Verin on turn 1.
 */
export const AGENT_PRIMER = `# Verin Primer (~1150 tokens)
\`.verin\` -> \`.wasm\` or LLVM native (\`--target wasm|llvm|native\`). Check in 5ms: \`verin check <f.verin> --json\`.

## 5 Laws & Semantics
1. \`{...}\` = blocks & records (\`{a: 1}\`), NEVER directive config.
2. \`(...)\` = args, \`key: val\` options, & policy overrides (\`fast(max: 10)\`).
3. \`:\` = types, dialects, contracts (\`x: int\`, \`fn f(n: int): int\`, \`view v: int\`, \`machine M : Gw\`).
4. \`->\` = state transitions ONLY (\`-> review\`, \`after 24h -> timedOut\`).
5. \`under\` = monotonic compile-time \`policy\` (inner \`under\` only tightens budgets/caps).
- Top-level stmts = Level-1 script; top-level \`state\`s = Level-2 durable statechart. \`var x = 0\` persists in snapshots; bare \`x = 0\` is local.
- Raw blocks: \`<<<tag ... tag>>>\` (raw) & \`<<<$tag ... tag>>>\` (\`\${expr}\`). In \`|\` pipes, \`.\` = current item.

## Compact Grammar
\`\`\`ebnf
use     = "use" ( cap { "," cap } | mod_path [ "as" ident ] ) ;
policy  = "policy" ident "=" pref { "," pref } ;
fn/view = ("fn"|"view") ident "(" [ params ] ")" [ ":" type ] ( "=" expr | block ) ;
state   = [ "final" ] "state" ident [ "(" params ")" ] [ "under" pref ] "{" { entry | exit | var | on | timer | repeat | stmt } "}" ;
on      = "on" ( ident | "_" ) [ "(" idents ")" ] [ "when" expr ] ( block [ "->" target ] | "->" target ) ;
timer   = ( "after" | "every" ) dur [ "when" expr ] ( block [ "->" target ] | "->" target ) ;
trait   = "trait" ident "{" ... "}" ;  (* attach: has TraitA *)  contract = "contract" ident "{" { accepts | emits | view } "}" ;
migrate = "migrate" "from" ident block ;  (* upgrade saved snapshots *)
\`\`\`

## Capabilities, Built-ins, Methods & Pipes
- **Policies:** \`budget(fuel:, calls:, time:)\`, \`retry(after:, backoff:, cap:, jitter:, max:)\`, \`caps(fs: "ro"|"none", web: [...])\`, \`cwd(dir)\`, \`seed(n)\`.
- **Caps (\`use\` line 1):** \`fs\` (\`read(.) -> { path, text, lines, bytes }\`, \`read.stream\`, \`write\`, \`edit\`, \`glob("*.ext") -> [path]\`, \`list(".") -> [{ name, kind, size }]\`, \`exists\`, \`stat\`, \`mkdir\`, \`remove\`), \`web\` (get/post/put/delete), \`sh\` (\`$\`cmd\`\`), \`sql\`, \`kv\`, \`git\`, \`clock\`, \`rand\`, \`flags\`, \`pty\`.
- **Built-ins:** \`json\` (encode/decode), \`data\` (csv/ndjson), \`math\` (abs/min/max/floor/ceil/band/bor/bxor/bshl/bshr/imul/uadd/rotl), \`bytes\`, \`map\`, \`glob\`, \`path\`, \`ip\`, \`crypto\`, \`inState(s)\`.
- **Methods:** \`.len\`, \`.starts(p)\`, \`.ends(s)\`, \`.has(x)\`, \`.indexOf(s)\`, \`.slice(a,b)\`, \`.split(s)\`, \`.trim()\`, \`.lower()\`, \`.upper()\`, \`.charCode(i)\`; immutable records: \`r = r.set(k, v)\`.
- **Pipes (\`|\`):** \`where\`, \`map\` (always pass \`.\`, e.g. \`map(fs.read(.))\`), \`par\`, \`select\`, \`sort\`, \`group\`, \`tally\`, \`take\`, \`takeWhile\`, \`dropWhile\`, \`find\`, \`any\`, \`all\`, \`sum\`, \`min\`, \`max\`, \`flat\`, \`chunk\`, \`reverse\`, \`lines\`, \`len\`.
- **Match & Parallel:** \`parallel { a = e1; b = e2 }\`, \`race { ... }\`, \`match xs { [] => ...; [h, ...t] -> s }\`.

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
1. **Loops:** No \`while\`. Inside \`fn\`/scripts ALWAYS use \`for i in 0..n { if cond { break } ... }\` (\`repeat\` is ONLY valid inside a declared \`state\`).
2. **Syntax:** No \`let\`/\`const\` inside fns, \`function\`, \`===\`, or \`&\`/\`^\` — assign \`x = 1\`, use \`==\`/\`!=\`, \`math.band/bor/bxor/bshl/bshr\`. Keep \`else\` on the same line as \`}\` (\`} else {\`).
3. **Types & strings:** \`use\` on line 1; types use \`:\` (never \`->\`); \`view\`s are pure; no \`"str"+int\` (use \`str(n)\`/\`"\${n}"\`).
4. **Methods:** Never \`.startsWith\`/\`.endsWith\`/\`.includes\`/\`.contains\`/\`json.parse\` — use \`.starts\`/\`.ends\`/\`.has\`/\`json.decode\`; records: \`r = r.set(k, v)\`.
`;

export function getAgentPrimer(): string {
  return AGENT_PRIMER;
}
