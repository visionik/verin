/**
 * Compact <1,000-token Agent Primer for Verin (`verin skill`).
 * Strictly static for prompt-prefix caching across turns.
 */
export const AGENT_PRIMER = `# Verin Primer (<1000 tok)
\`.verin\` -> \`.wasm\`/LLVM. Check: \`verin check f.verin --json\`.

## 5 Laws
1. \`{...}\` blocks/records (\`{a:1}\`), never directive config.
2. \`(...)\` args, \`k:v\` opts, policy overrides (\`fast(max:10)\`).
3. \`:\` types/contracts (\`x:int\`, \`fn f(n:int):int\`, \`view v:int\`, \`machine M:Gw\`).
4. \`->\` transitions ONLY (\`-> rev\`, \`after 24h -> err\`).
5. \`under\` monotonic \`policy\` (nested only tightens).
Top stmts = script; \`state\`s = durable statechart. \`var x = 0\` persists; \`x = 0\` local. Raw: \`<<<t ... t>>>\` / \`<<<$t ... t>>>\`. Pipe item: \`.\`.

## Syntax & Stdlib
- Decls: \`use c1,c2\`(line 1); \`policy p=budget(fuel:,calls:,time:),retry(after:,backoff:,cap:,max:),caps(fs:"ro"|"none",web:[...])\`; \`fn/view f(a):T=e|{...}\`; \`[final] state s(a){entry|exit|var|on ev(x) [when g]{...}->dst|after 5s->dst|repeat}\`; \`trait/contract/migrate\`.
- Caps: \`fs\`(\`read(.)->{path,text,lines,bytes}\`,\`write/edit/glob/list/exists/stat/mkdir/remove/append\`), \`web\`(get/post/put/delete), \`sh\`(\`$\`cmd\`\`), \`os/net/proc\`(--allow-cap), \`sql/kv/git/clock/rand/flags/pty\`.
- Built-ins: \`json\`(encode/decode), \`data\`(csv/ndjson), \`int/num/str/bool/len/keys/entries/uniq/type_of\`, \`math\`(abs/min/max/floor/ceil/band/bor/bxor/bshl/bshr/rotl), \`bytes/map/glob/path/ip/crypto\`, \`in(a,b)\`, \`x is str|record|list|bool|int|null\`(\`is not\`).
- Methods: \`.len/.starts/.ends/.has/.indexOf/.slice/.split/.trim/.lower/.upper/.charCode/.push\`; \`[...a,x]\`; \`r[k]=v\`,\`r[k]+=n\`,\`r.a=v\`.
- Pipes: \`where/map(fn(.))/par/select/sort([-.a,.b])/group/tally/take/takeWhile/dropWhile/find/any/all/sum/min/max/flat/chunk/reverse/lines/len\`.
- Match/Par: \`parallel { a=e1; b=e2 }\`, \`race { ... }\`, \`match xs { []=>...; [h,...t]->s }\`.

## Examples
\`\`\`verin
use fs
policy a = budget(fuel: 50000, calls: 200, time: 5s), caps(fs: "ro")
return under a { fs.glob("src/**/*.ts") | map(fs.read(.)) | where(.lines > 100) | select("path", "lines") | take(5) }
\`\`\`
\`\`\`verin
use fs, sh, web
policy r = retry(after: 5s, backoff: 2x, cap: 30s, max: 3)
var ok = false; view canShip: bool = ok
invariant !(in(deploy) && !canShip); eventually in(done, aborted)
state test { repeat { t = try $\`npm test\`; until t.ok; retry under r } else -> aborted; -> rev }
state rev { on approve { ok = true } -> deploy; on reject -> aborted }
state deploy {
  o = transact { s = web.post("https://api.example/s", {})?; unwind web.delete("https://api.example/s/" + s.json.id); $\`./ship.sh\`? }
  if o.ok { -> done } else { -> aborted }
}
final state done; final state aborted
\`\`\`
\`\`\`verin
trait Stop { on cancel(w) -> stopped(w); final state stopped(w) }
contract Gw { accepts pay(n: int); emits paid(n: int); view ok: bool }
machine Pay : Gw { has Stop; view ok: bool = true; state ready { on pay(n) { emit paid(n) } } }
\`\`\`

## Gotchas
1. Loops: \`for i in 0..n\`, \`for x in xs\`, \`while cond [max N]\` (\`repeat\` state-only). Bitwise: \`& ^ << >>\`, \`math.bor(a,b)\`.
2. No \`let/const/function/===/#\`: use \`x = 1\`, \`fn f(a)\`, \`==/!=\`, \`//\`.
3. \`use\` line 1; types \`:\`; \`view\` pure; \`json.decode\` returns val or \`null\` (no \`try\`); no \`"s"+int\` (\`str(n)\`/\`"\${n}"\`).
`;

export function getAgentPrimer(): string {
  return AGENT_PRIMER;
}
