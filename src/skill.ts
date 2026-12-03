/**
 * Compact <1,000-token Agent Primer for Verin (`verin skill`).
 * Strictly static for prompt-prefix caching across turns.
 */
export const AGENT_PRIMER = `# Verin Primer (<1000 tok)
\`.verin\`->\`.wasm\`/LLVM. Check:\`verin check f.verin --json\`.

## 5 Laws
1.\`{...}\` blocks/records(\`{a:1}\`,pun\`{a,b}\`),not config.
2.\`(...)\` args,\`k:v\` opts,policy overrides(\`fast(max:10)\`).
3.\`:\` types/contracts(\`x:int\`,\`fn f(n:int):int\`,\`machine M:Gw\`).
4.\`->\` transitions ONLY(\`->rev\`,\`after 24h->err\`).
5.\`under\` monotonic \`policy\`(nested tightens).
Top=script;\`state\`s=durable.\`[transient] var x=0\` persists;\`x=0\` local.Raw:\`<<<t...t>>>\`.Pipe:\`.\`.

## Syntax & Stdlib
- Decls:\`unit u\`+\`impl{...}\`(priv/deferred);\`use c1,c2\`/\`./u\`;\`policy p=budget(fuel:,calls:,time:),retry(after:,backoff:,cap:,max:),caps(fs:"ro"|"none",web:[...])\`;\`bitset B:u8{a,b}\`;\`struct C(P){[readonly|private] f:T=v;invariant e;[pure] fn m([var] self)}\`+\`super.*\`;\`[pure] fn get.cost(a):T=e|{...}\`;\`host fn f(a):T ensures e\`;\`const c=pureFn()\`;\`[initial|final] state s(a){entry|exit|var|invariant|always->d|history->d|state c|on a,b|on *[when g]{raise ev}->d|after 5s->d|repeat}\`;\`flow{supervise{...}}\`;\`trait/contract/migrate\`.
- OOP/Dot:\`with x{.m();.f=v}\`(no nest;pipe\`.\`ok);\`.Variant\` enum;\`S{a,b}\`/\`s with{a}\` pun.
- Caps/Std:\`fs/web/sh($\`...\`),os/net/proc/sql/kv/git/clock/rand/flags/pty\`;\`json/data/math/bytes/map/glob/path/ip/crypto\`;\`int/num/str/bool/len/keys/entries/uniq/in(a,b)\`;\`x is T\`.
- Methods:\`.len/.starts/.ends/.has/.indexOf/.slice/.split/.trim/.lower/.upper/.charCode/.push\`;bit:\`.and/.or/.xor/.not/.and.not/.shl/.shr/.shr.u\`(no\`&/^/<</>>\`);bitset:\`.all/.any/.none/.raw/.count/.clear/.fill\`.
- SIMD:\`u8/i8x16..64\`,\`u16/i16x8..32\`,\`u32/i32/f32x4..16\`,\`f64x2..8\`,\`boolx2..64\`;\`T.splat/zero/load/load.pad/join\`,\`.store/.store.part/.add.sat/.sub.sat/.fma/.min/.max/.clamp/.abs/.sqrt/.sum/.with/.swizzle/.slide/.zip.lo|hi/.unzip.even|odd/.to.<e>/.lo/.hi/.as.<T>\`,mask\`.any/.all/.none/.count/.bitmask/.first/.select\`+\`&&/||/!\`.Auto-SoA(\`aos T[]\`).
- Pipes:\`where/map/parallel/select/sort/group/tally/take/find/any/all/sum/min/max/flat/chunk/reverse/lines/len\`;\`parallel/race{...}\`,\`match xs{[h,...t]->s}\`,\`.history/.deepHistory\`.

## Examples
\`\`\`verin
use fs
policy a=budget(fuel:50000,calls:200,time:5s),caps(fs:"ro")
return under a{fs.glob("src/**/*.ts")|map(fs.read)|where(.lines>100)|select("path","lines")|take(5)}
\`\`\`
\`\`\`verin
use fs,sh,web
policy r=retry(after:5s,backoff:2x,cap:30s,max:3)
var ok=false;view ship:bool=ok
invariant !(in(dep)&&!ship);eventually in(done,err)
state t{repeat{r=try $\`npm test\`;until r.ok;retry under r}else->err;->rev}
state rev{on ok{ok=true}->dep;on no->err}
state dep{o=transact{s=web.post("https://a/s",{})?;unwind web.delete("https://a/s/"+s.json.id);$\`./ship\`?};if o.ok{->done}else{->err}}
final state done;final state err
\`\`\`
\`\`\`verin
trait Stop{on cancel(w)->stopped(w);final state stopped(w)}
contract Gw{accepts pay(n:int);emits paid(n:int);view ok:bool}
machine Pay:Gw{has Stop;view ok:bool=true;state ready{on pay(n){emit paid(n)}}}
\`\`\`

## Gotchas
1.\`for i in 0..n\`,\`forall/exists i in 0..n:p\`,\`while c\`,\`a=b=0\`,\`a,b=b,a\`,\`simulate(seed:1){mock f(x)=>e}\`.
2.\`use\` L1;\`:\` types;\`view\`/\`pure fn\` pure;\`==/!=\`;\`//\`;\`str(n)\`/\`"\${n}"\`.
`;

export function getAgentPrimer(): string {
  return AGENT_PRIMER;
}
