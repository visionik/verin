/**
 * Compact <1,000-token Agent Primer for Verin (`verin skill`).
 * Strictly static for prompt-prefix caching across turns.
 */
export const AGENT_PRIMER = `# Verin Primer (<1000 tok)
\`.verin\`->\`.wasm\`/LLVM. Check:\`verin check f.verin --json\`.

## 5 Laws
1.\`{...}\` blocks/records(\`{a:1}\`,\`{a,b}\`).
2.\`(...)\` args,\`k:v\` opts,policy(\`p(max:10)\`).
3.\`:\` types/contracts(\`x:int\`,\`fn f(n:int):int\`,\`machine M:Gw\`).
4.\`->\` transitions ONLY(\`->rev\`,\`after 24h->err\`).
5.\`under\` monotonic \`policy\`.
Top=script;\`state\`=durable.\`[transient] var x=0\` persists;\`x=0\` local.Raw:\`<<<t...t>>>\`.Pipe:\`.\`.

## Syntax & Stdlib
- Decls:\`unit[(raw)] u;interface{sigs};impl{fn T.m{}}\`;\`use c1,c2\`/\`./u\`;\`policy p=budget(fuel:,calls:,time:),retry(after:,backoff:,cap:,max:),caps(fs:"ro"|"none",web:[...])\`;\`bitset B:u8{a,b}\`;\`struct[(c[,packed,align:N])] D{f:T=v}\`;\`object C(P){[readonly|private] f:T=v;invariant e;[pure] fn m([var] self)}\`+\`super.*\`;\`[pure] fn a.b(x):T=e|{...}\`;\`host fn f(a):T ensures e\`;\`const c=f()\`;\`grammar G:docopt<<<...>>>\`;\`[initial|final] state s(a){entry|exit|var|invariant|always->d|history->d|state c|on a,b|on *[when g]{raise e}->d|after 5s->d|repeat}\`;\`flow{supervise{...};n=M() under caps(...)}\`;\`trait/contract/migrate\`.
- Sys(--allow-cap):\`use sys.ffi|mem|thread\`;\`if target.os=="macos"{}\`;\`extern "C"[from]{fn f(var o:i32)}\`;\`export "C" fn\`;\`c""\`;\`Ptr[T]/MemView/Mutex/Cond/Atomic[T]\`.
- OOP:\`with x{.m();.f=v}\`;\`.V\` enum;\`S{a,b}\`/\`{...s,a:1}\`.
- Caps/Std:\`fs/web/sh($\`...\`),os.args/net/proc/sql/kv/git/clock/rand/flags/pty/gpu/sys.*\`;\`cli/json/data/math/bytes/map/glob/path/ip/crypto\`;\`int/num/str/bool/len/keys/entries/uniq/in(a,b)\`;\`x is T\`.
- Methods:\`.len/.starts/.ends/.has/.indexOf/.slice/.split/.trim/.lower/.upper/.charCode/.push\`;bit:\`&|^~<<>>>>>/.and/.or/.xor/.not/.shl/.shr/.shr.u\`;bs:\`.all/.any/.none/.raw/.count/.clear/.fill\`.
- SIMD:\`u8..f64x2..64,boolx2..64\`;\`T.splat/zero/load/join\`,\`.store/.add.sat/.sub.sat/.fma/.min/.max/.clamp/.abs/.sqrt/.sum/.with/.swizzle/.slide/.zip/.unzip/.to.<e>/.lo/.hi/.as.<T>\`,mask\`.any/.all/.none/.count/.bitmask/.first/.select\`.
- Pipes(\`|>\`):\`where/map/par/select/sort/group/tally/take/find/any/all/sum/min/max/flat/chunk/rev/lines/len/parse(G)\`;\`flow{a==>b}\`;\`match{1,2=>a;[h,...t]=>s}\`,\`.history\`.

## Examples
\`\`\`verin
use fs
policy a=budget(fuel:5000,calls:20,time:5s),caps(fs:"ro")
return under a{fs.glob("src/*.ts")|>map(fs.read)|>where(.lines>100)|>select("path")|>take(5)}
\`\`\`
\`\`\`verin
use fs,sh,web
policy r=retry(after:5s,backoff:2x,cap:30s,max:3)
var ok=false;view ship:bool=ok
invariant !(in(d)&&!ship);eventually in(done,err)
state t{repeat{r=try $\`npm test\`;until r.ok;retry under r}else->err;->rev}
state rev{on ok{ok=true}->d;on no->err}
state d{o=transact{s=web.post("a",{})?;unwind web.delete("a/"+s.json.id);$\`./s\`?};if o.ok{->done}else{->err}}
final state done;final state err
\`\`\`
\`\`\`verin
trait Stop{on cancel(w)->end(w);final state end(w)}
contract Gw{accepts pay(n:int);emits paid(n:int);view ok:bool}
machine Pay:Gw{has Stop;view ok:bool=true;state r{on pay(n){emit paid(n)}}}
\`\`\`

## Gotchas
1.\`for i in 0..n\`,\`forall/exists i in 0..n:p\`,\`while c\`,\`a=b=0\`,\`a,b=b,a\`,\`simulate(seed:1){mock f(x)=>e}\`.
2.\`use\` L1;\`:\` types;\`view\`/\`pure\` pure;\`==/!=\`;\`//\`;\`"\${n}"\`.
`;

export function getAgentPrimer(): string {
  return AGENT_PRIMER;
}
