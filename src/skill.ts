/**
 * Compact <1,000-token Agent Primer for Verin (`verin skill`).
 * Strictly static for prompt-prefix caching across turns.
 */
export const AGENT_PRIMER = `# Verin Primer (<1000 tokens)
\`.verin\` -> \`.wasm\` or LLVM native. Check: \`verin check <f.verin> --json\`.

## 5 Laws
1. \`{...}\` blocks/records (\`{a: 1}\`), never directive config.
2. \`(...)\` args, \`k: v\` opts, policy overrides (\`fast(max: 10)\`).
3. \`:\` types/contracts (\`x: int\`, \`fn f(n: int): int\`, \`view v: int\`, \`machine M : Gw\`).
4. \`->\` state transitions ONLY (\`-> review\`, \`after 24h -> timedOut\`).
5. \`under\` monotonic \`policy\` (nested \`under\` only tightens budgets/caps).
Top-level stmts = script; \`state\`s = durable statechart. \`var x = 0\` persists; \`x = 0\` local. Raw: \`<<<tag ... tag>>>\` / \`<<<$tag ... tag>>>\`. Pipe item: \`.\`.

## Syntax & Stdlib
- Decls: \`use c1, c2\` (line 1); \`policy p = budget(fuel:,calls:,time:), retry(after:,backoff:,cap:,jitter:,max:), caps(fs:"ro"|"none",web:[...])\`; \`fn/view f(a): T = expr | { ... }\`; \`[final] state s(a) { entry|exit|var|on ev(x) [when g] { ... } -> dst|after 5s -> dst|repeat }\`; \`trait\`, \`contract\`, \`migrate from v1\`.
- Caps: \`fs\` (\`read(.)->{path,text,lines,bytes}\`, \`write/edit/glob/list/exists/stat/mkdir/remove/append\`), \`web\` (get/post/put/delete), \`sh\` (\`$\`cmd\`\`), \`os/net/proc\` (native \`--allow-cap\`), \`sql/kv/git/clock/rand/flags/pty\`.
- Built-ins: \`json\`(encode/decode), \`data\`(csv/ndjson), \`int/num/str/bool/len/keys/entries/uniq/type_of\`, \`math\`(abs/min/max/floor/ceil/band/bor/bxor/bshl/bshr/rotl), \`bytes\`, \`map/glob/path/ip/crypto\`, \`in(a, b)\`, \`x is str|record|list|bool|int|null\` (\`is not\`).
- Methods: \`.len/.starts/.ends/.has/.indexOf/.slice/.split/.trim/.lower/.upper/.charCode/.push\`; \`[...a,x]\`; \`r[k]=v\`, \`r[k]+=n\`, \`r.a=v\`.
- Pipes: \`where/map(fn(.))/par/select/sort([-.a,.b])/group/tally/take/takeWhile/dropWhile/find/any/all/sum/min/max/flat/chunk/reverse/lines/len\`.
- Concurrency/Match: \`parallel { a = e1; b = e2 }\`, \`race { ... }\`, \`match xs { [] => ...; [h, ...t] -> s }\`.

## Examples
\`\`\`verin
use fs
policy audit = budget(fuel: 50000, calls: 200, time: 5s), caps(fs: "ro")
return under audit { fs.glob("src/**/*.ts") | map(fs.read(.)) | where(.lines > 100) | select("path", "lines") | take(5) }
\`\`\`
\`\`\`verin
use fs, sh, web
policy r = retry(after: 5s, backoff: 2x, cap: 30s, max: 3)
var ok = false; view canShip: bool = ok
invariant !(in(deploying) && !canShip); eventually in(done, aborted)
state test { repeat { t = try $\`npm test\`; until t.ok; retry under r } else -> aborted; -> review }
state review { on approve { ok = true } -> deploying; on reject -> aborted }
state deploying {
  out = transact { s = web.post("https://api.example/slots", {})?; unwind web.delete("https://api.example/slots/" + s.json.id); $\`./rollout.sh\`? }
  if out.ok { -> done } else { -> aborted }
}
final state done; final state aborted
\`\`\`

## Gotchas
1. Loops: \`for i in 0..n\`, \`for x in xs\`, \`while cond [max N]\` (\`repeat\` state-only). Bitwise: \`&\`, \`^\`, \`<<\`, \`>>\`, \`math.bor(a,b)\`.
2. No \`let\`/\`const\` in fns, \`function\`, \`===\`, \`#\` comments: use \`x = 1\`, \`fn f(a)\`, \`==\`/\`!=\`, \`//\`.
3. \`use\` line 1; types \`:\`; \`view\`s pure; \`json.decode\` returns value or \`null\` (no \`try\`); no \`"s"+int\` (\`str(n)\`/\`"\${n}"\`).
`;

export function getAgentPrimer(): string {
  return AGENT_PRIMER;
}
