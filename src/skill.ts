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
Top=script; \`state\`s=durable statechart. \`var x=0\` persists; \`x=0\` local. Raw:\`<<<t...t>>>\`/\`<<<$t...t>>>\`. Pipe:\`.\`.

## Syntax & Stdlib
- Decls: \`use c1,c2\`(L1); \`policy p=budget(fuel:,calls:,time:),retry(after:,backoff:,cap:,max:),caps(fs:"ro"|"none",web:[...])\`; \`bitset B:u8{a,b}\`; \`fn/view f(a):T=e|{...}\`; \`[initial|final] state s(a){entry|exit|var|invariant|always->d|history->d|state c|on a,b|on err.*|on *[when g]{raise ev}->d|after 5s->d|repeat}\`; \`trait/contract/migrate\`.
- Caps: \`fs\`(\`read(.)->{path,text,lines,bytes}\`,\`write/edit/glob/list/exists/stat/mkdir/remove/append\`),\`web\`,\`sh\`(\`$\`cmd\`\`),\`os/net/proc\`(--allow-cap),\`sql/kv/git/clock/rand/flags/pty\`.
- Built-ins: \`json\`(encode/decode),\`data\`(csv/ndjson),\`int/num/str/bool/len/keys/entries/uniq/type_of\`,\`math\`(abs/min/max/floor/ceil/band/bor/bxor/bshl/bshr/rotl),\`bytes/map/glob/path/ip/crypto\`,\`in(a,b)\`,\`x is str|record|list|bool|int|null\`.
- Methods: \`.len/.starts/.ends/.has/.indexOf/.slice/.split/.trim/.lower/.upper/.charCode/.push\`; bitset:\`.all/.any/.none/.raw/.count/.clear/.fill\`;\`[...a,x]\`;\`r[k]=v\`,\`r.a=v\`.
- Pipes: \`where/map/par/select/sort/group/tally/take/takeWhile/dropWhile/find/any/all/sum/min/max/flat/chunk/reverse/lines/len\`.
- Par/SCXML: \`parallel{a=e1;b=e2}\`,\`race{...}\`,\`match xs{[]=>...;[h,...t]->s}\`,\`internal->d\`,\`.history\`/\`.deepHistory\`,\`->par(a2,b2)\`,\`final state ok(v)\`->\`on done(v)\`.

## Examples
\`\`\`verin
use fs
policy a = budget(fuel:50000, calls:200, time:5s), caps(fs:"ro")
return under a { fs.glob("src/**/*.ts") | map(fs.read) | where(.lines>100) | select("path","lines") | take(5) }
\`\`\`
\`\`\`verin
use fs, sh, web
policy r = retry(after:5s, backoff:2x, cap:30s, max:3)
var ok = false; view canShip: bool = ok
invariant !(in(deploy) && !canShip); eventually in(done, aborted)
state test { repeat { t=try $\`npm test\`; until t.ok; retry under r } else->aborted; ->rev }
state rev { on approve { ok=true }->deploy; on reject->aborted }
state deploy { o=transact { s=web.post("https://api/s",{})?; unwind web.delete("https://api/s/"+s.json.id); $\`./ship.sh\`? }; if o.ok {->done} else {->aborted} }
final state done; final state aborted
\`\`\`
\`\`\`verin
trait Stop { on cancel(w)->stopped(w); final state stopped(w) }
contract Gw { accepts pay(n:int); emits paid(n:int); view ok:bool }
machine Pay:Gw { has Stop; view ok:bool=true; state ready { on pay(n){ emit paid(n) } } }
\`\`\`

## Gotchas
1. Loops: \`for i in 0..n\`, \`for x in xs\`, \`while cond [max N]\`(\`repeat\` state-only). Bitwise:\`& ^ << >>\`,\`math.bor(a,b)\`.
2. No \`let/const/function/===/#\`: use \`x=1\`, \`fn f(a)\`, \`==/!=\`, \`//\`.
3. \`use\` L1; \`:\` types; \`view\` pure; \`json.decode\`->val|\`null\`; use \`str(n)\`/\`"\${n}"\`.
`;

export function getAgentPrimer(): string {
  return AGENT_PRIMER;
}
