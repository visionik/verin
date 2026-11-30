/**
 * Compact <1,000-token Agent Primer for Verin (`verin skill`).
 * Combines The 5 Laws, compact EBNF grammar, capability/pipe cheat sheet,
 * 3 canonical examples, and top gotchas so any LLM writes valid Verin on turn 1.
 */
export const AGENT_PRIMER = `# Verin Primer (~995 tokens)
\`.verin\` -> \`.wasm\` or LLVM native. Check: \`verin check <f.verin> --json\`.

## 5 Laws
1. \`{...}\` = blocks/records (\`{a: 1}\`), never directive config.
2. \`(...)\` = args, \`key: val\` opts, policy overrides (\`fast(max: 10)\`).
3. \`:\` = types/dialects/contracts (\`x: int\`, \`fn f(n: int): int\`, \`view v: int\`, \`machine M : Gw\`).
4. \`->\` = state transitions ONLY (\`-> review\`, \`after 24h -> timedOut\`).
5. \`under\` = monotonic \`policy\` (nested \`under\` only tightens budgets/caps).
Top-level stmts = script; \`state\`s = durable statechart. \`var x = 0\` persists; \`x = 0\` is local. Raw: \`<<<tag ... tag>>>\` / \`<<<$tag ... tag>>>\`. Pipe item: \`.\`.

## Grammar
\`\`\`ebnf
use     = "use" ( cap { "," cap } | mod_path [ "as" ident ] ) ;
policy  = "policy" ident "=" pref { "," pref } ;
fn/view = ("fn"|"view") ident "(" [ params ] ")" [ ":" type ] ( "=" expr | block ) ;
state   = [ "final" ] "state" ident [ "(" params ")" ] [ "under" pref ] "{" { entry | exit | var | on | timer | repeat | stmt } "}" ;
on/tmr  = ("on" ident [ "(" idents ")" ] | ("after"|"every") dur) [ "when" expr ] ( block [ "->" target ] | "->" target ) ;
compose = "trait" ident "{" ... "}" | "contract" ident "{" { accepts | emits | view } "}" | "migrate" "from" ident block ;
\`\`\`

## Stdlib, Caps & Pipes
- **Policies:** \`budget(fuel:,calls:,time:)\`, \`retry(after:,backoff:,cap:,jitter:,max:)\`, \`caps(fs:"ro"|"none",web:[...])\`, \`cwd/seed\`.
- **Caps (\`use\` line 1):** \`fs\` (\`read(.)->{path,text,lines,bytes}\`, \`read.stream\`, \`write\`, \`edit\`, \`glob("*.ext")->[path]\`, \`list(".")->[{name,kind,size}]\`, \`exists/stat/mkdir/remove\`), \`web\` (get/post/put/delete), \`sh\` (\`$\`cmd\`\`), \`sql\`, \`kv\`, \`git\`, \`clock\`, \`rand\`, \`flags\`, \`pty\`.
- **Built-ins:** \`json\`(encode/decode), \`data\`(csv->strs/ndjson), \`int/num/str/keys/entries/uniq\`, \`math\`(abs/min/max/floor/ceil/band/bor/bxor/bshl/bshr/imul/uadd/rotl), \`bytes\`(\`bytes(s)\`,\`builder()\`,\`.extend/.bytes()/.str()\`,\`hex.decode\`), \`map/glob/path/ip/crypto/inState\`.
- **Methods:** \`.len/.starts(p)/.ends(s)/.has(x)/.indexOf(s)/.slice(a,b)/.split(s)/.trim()/.lower()/.upper()/.charCode(i)/.push(x)\`; \`[...a,x]\`; \`r[k]=v\`, \`r[k]+=n\`, \`r.a=v\`.
- **Pipes:** \`where/map(fn(.))/par/select/sort/sort([-.a,.b])/group/tally/take/takeWhile/dropWhile/find/any/all/sum/min/max/flat/chunk/reverse/lines/len\`.
- **Concurrency/Match:** \`parallel { a { ... } b { ... } } { on all_done(...) ... }\`, \`race { ... }\`, \`match xs { [] => ...; [h, ...t] -> s }\`.

## Examples
\`\`\`verin
use fs
policy audit = budget(fuel: 50000, calls: 200, time: 5s), caps(fs: "ro")
return under audit { fs.glob("src/**/*.ts") | map(fs.read(.)) | where(.lines > 100) | select("path", "lines") | take(5) }
\`\`\`
\`\`\`verin
use fs, sh, web
policy ciRetry = retry(after: 5s, backoff: 2x, cap: 30s, jitter: 20%, max: 3)
var approved = false; view canShip: bool = approved
invariant !(inState(deploying) && !canShip); eventually inState(done) || inState(aborted)
state testing { repeat { r = try $\`npm test\`; until r.ok; retry under ciRetry } else -> aborted; -> review }
state review { on approve { approved = true } -> deploying; on reject -> aborted }
state deploying {
  out = transact { slot = web.post("https://api.example/slots", {})?; unwind web.delete("https://api.example/slots/" + slot.json.id); $\`./rollout.sh\`? }
  if out.ok { -> done } else { -> aborted }
}
final state done; final state aborted
\`\`\`
\`\`\`verin
trait Cancellable { on cancel(why) -> cancelled(why); final state cancelled(why) }
contract Gateway { accepts charge(n: int); emits paid(n: int); view ok: bool }
machine Stripe : Gateway { has Cancellable; view ok: bool = true; state ready { on charge(n) { emit paid(n) } } }
\`\`\`

## Gotchas
1. Loops: \`for i in 0..n\`, \`for x in xs\`, fuel-bounded \`while cond [max N]\` (\`repeat\` is state-only). Bitwise: \`&\`, \`^\`, \`<<\`, \`>>\`, \`math.bor(a,b)\`.
2. No \`let\`/\`const\` in fns, \`function\`, \`===\`, \`#\` comments: use \`x = 1\`, \`fn f(a)\`, \`==\`/\`!=\`, \`//\`.
3. \`use\` line 1; types \`:\`; \`view\`s pure; state rules \`in(a, b)\` / \`inState(a)\`; no \`"s"+int\` (\`str(n)\`/\`"\${n}"\`).
`;

export function getAgentPrimer(): string {
  return AGENT_PRIMER;
}
