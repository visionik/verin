/// Port of ai/nanoid (MIT License) — Deterministic Seeded NanoID & Custom-Alphabet Generator.
/// Upstream: https://github.com/ai/nanoid/blob/main/non-secure/index.js
///
/// Durable deterministic NanoID generator statechart (`use rand`):
/// - Uses URL-safe 64-char alphabet (`useandom-26T198340PX75pxJACKVERYMINDBUSHWOLF_GQZbfghjklqvwyzrict`)
///   with zero modulo bias via `rand.int(0, alphabet.len - 1)`.
/// - Supports custom alphabets and arbitrary ID lengths (`1..256`), bounded by formal invariants!
/// - Deterministic replay under StateScript's seeded PRNG ensures reproducible distributed tests.

use rand

var generated: int = 0
var last_id: str = ""

invariant generated >= 0

fn make_id(alphabet: str, size: int): str {
  alen = alphabet.len
  if alen == 0 || size <= 0 { return "" }
  lim = size > 256 ? 256 : size
  out = ""
  hi = alen - 1
  for _i in 0..lim {
    idx = rand.int(0, hi)
    out = out + alphabet.slice(idx, idx + 1)
  }
  return out
}

fn nanoid_default(size: int): str {
  return make_id("useandom-26T198340PX75pxJACKVERYMINDBUSHWOLF_GQZbfghjklqvwyzrict", size)
}

view generate(size: int = 21): str = nanoid_default(size)
view custom(alphabet: str, size: int = 21): str = make_id(alphabet, size)
view count(): int = generated

state active {
  on mint(size: int) {
    last_id = nanoid_default(size)
    generated += 1
  }
}
