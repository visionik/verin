import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import {
  buildNativeBinary,
  compile,
  CompileError,
  createWasmRtMachine,
  detectLlvmToolchain,
  emitLean4,
  emitSmtLib,
  emitTlaPlus,
  extractDoctests,
  formatVerin,
  generateMarkdownDocs,
  initMachine,
  InvariantViolationError,
  type CompileOptions,
} from "../src/index.ts";

const tc = detectLlvmToolchain();

function runAllThree(
  src: string,
  opts: CompileOptions = {},
): { safe: any; fast: any; native?: any } {
  const { wasm: wSafe } = compile(src, { ...opts, mode: "safe" });
  const safe = initMachine(wSafe).output;

  const { wasm: wFast, checked } = compile(src, { ...opts, mode: "fast", runtime: "wasm-rt" });
  const fm = createWasmRtMachine(wFast);
  let fast: any;
  try {
    fast = fm.snapshot.output;
  } finally {
    (fm as any).destroy?.();
  }

  let native: any = undefined;
  if (tc.available) {
    const dir = mkdtempSync(join(tmpdir(), "verin-tp7-"));
    try {
      const exe = join(dir, "tp7_bin");
      const driver = `#include "machine.h"
#include <stdio.h>
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal j = verin_json_encode(h, h->output);
  VerinStr* s = (VerinStr*)(uintptr_t)(j & VERIN_PTR_MASK);
  fwrite(s->ptr, 1, s->len, stdout);
  verin_machine_free(m);
  return 0;
}`;
      buildNativeBinary(checked, { mode: "fast", kind: "exe", outPath: exe, driverCSource: driver });
      const stdout = execFileSync(exe, { encoding: "utf8" });
      native = JSON.parse(stdout);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return { safe, fast, native };
}

function assertAllThreeEqual(src: string, expected: unknown, opts: CompileOptions = {}): void {
  const res = runAllThree(src, opts);
  assert.deepEqual(res.safe, expected, "Safe WASM mismatch");
  assert.deepEqual(res.fast, expected, "Fast i64 WASM mismatch");
  if (tc.available) {
    assert.deepEqual(res.native, expected, "LLVM Native mismatch");
  }
}

function assertCompileFails(src: string, pattern: RegExp, opts: CompileOptions = {}): void {
  assert.throws(
    () => compile(src, opts),
    (err: unknown) => {
      assert.ok(err instanceof CompileError || err instanceof Error, `Expected error, got ${String(err)}`);
      assert.match(err.message, pattern);
      return true;
    },
  );
}

// ============================================================================
// 1. Strict TP7 `unit` + `interface { ... }` + omitted-sig `impl { ... }`
// ============================================================================
test("1. Strict TP7 unit cart with interface, omitted-sig impl bodies, private helpers, dotted fns, and value struct methods (3-engine parity)", () => {
  const cartUnit = `
/// Shopping cart unit with clamped cent totals.
unit cart

interface {
  /// Default billing currency.
  const CURRENCY: str = "USD"

  /// Value-type shopping cart.
  object Cart {
    readonly items: int = 0
    readonly totalCents: int = 0
    private auditTag: int = 7

    /// Construct an empty Cart.
    pure fn new(): Cart
    /// Add cents to the cart (clamped non-negative).
    fn add(var self, cents: int)
    /// Current total in cents.
    pure fn get.total(self): int
    /// Internal audit tag.
    pure fn get.tag(self): int
  }

  /// Format integer cents as whole dollars.
  pure fn format.cents(c: int): str
}

impl {
  const MAX_CENTS: int = 10000000
  pure fn clamp(n: int): int {
    if n < 0 { return 0 }
    if n > MAX_CENTS { return MAX_CENTS }
    return n
  }

  // TP7 omitted-signature bodies: inherit pure, params, self/var self, and return type from interface!
  fn Cart.new {
    return Cart { items: 0, totalCents: 0 }
  }
  fn Cart.add {
    self.items += 1
    self.totalCents += clamp(cents)
  }
  fn Cart.get.total {
    return self.totalCents
  }
  fn Cart.get.tag {
    return self.auditTag
  }
  fn format.cents {
    return "$" + str(c / 100)
  }
}
`;

  const mainSrc = `
use ./cart

c = cart.Cart.new()
c.add(500)
c.add(-200)
c.add(700)
total = c.get.total()
items = c.items
tag = c.get.tag()
label = cart.format.cents(total)
cur = cart.CURRENCY
return { total, items, tag, label, cur }
`;

  assertAllThreeEqual(
    mainSrc,
    { total: 1200, items: 3, tag: 7, label: "$12", cur: "USD" },
    { virtualModules: { "./cart": cartUnit } },
  );
});

// ============================================================================
// 2. Large TP7 unit + struct Child(Parent) + super.* + mixed short/full impl
// ============================================================================
test("2. Strict TP7 unit store + struct PromoStore(Store) embedding, inherited methods, overrides, super.*, & mixed short/full impl (3-engine parity)", () => {
  const storeUnit = `
unit store

interface {
  const DEFAULT_TAX: float = 0.08

  object Store {
    taxRate: float = 0.08
    basePrice: int

    pure fn new(taxRate: float, basePrice: int): Store
    pure fn get.cost(self, qty: int): int
    fn set.price(var self, price: int)
    pure fn get.price(self): int
  }

  object PromoStore(Store) {
    discount: int = 0

    pure fn new(taxRate: float, basePrice: int, discount: int): PromoStore
    pure fn get.cost(self, qty: int): int
    fn apply.bump(var self, delta: int)
  }

  pure fn calc.bulk(price: int, qty: int): int
}

impl {
  const FLOOR_PRICE: int = 1
  pure fn clampPrice(p: int): int {
    return p < FLOOR_PRICE ? FLOOR_PRICE : p
  }

  // Short omitted-signature bodies
  fn Store.new {
    return Store { taxRate, basePrice: clampPrice(basePrice) }
  }
  fn Store.get.cost {
    return self.basePrice * qty
  }
  fn Store.set.price {
    self.basePrice = clampPrice(price)
  }
  // Full signature optionally repeated & verified against interface
  pure fn Store.get.price(self): int {
    return self.basePrice
  }

  fn PromoStore.new {
    return PromoStore { taxRate, basePrice: clampPrice(basePrice), discount }
  }
  fn PromoStore.get.cost {
    raw = super.get.cost(qty) - self.discount
    return raw > 0 ? raw : 0
  }
  fn PromoStore.apply.bump {
    super.set.price(self.basePrice + delta)
  }

  fn calc.bulk {
    return clampPrice(price) * qty
  }
}
`;

  const mainSrc = `
use ./store
use ./store as st

s = store.Store.new(store.DEFAULT_TAX, 25)
c1 = s.get.cost(4)
s.set.price(30)
c2 = s.get.cost(4)

p = st.PromoStore.new(0.1, 20, 15)
pc1 = p.get.cost(3)
// Inherited un-overridden mutating and immutable methods from Store:
p.set.price(25)
pPrice = p.get.price()
pc2 = p.get.cost(3)
// Override calling super.set.price(var self) while preserving PromoStore.discount!
p.apply.bump(5)
pc3 = p.get.cost(3)
// Direct struct literal of embedded Child with both parent & child fields
p2 = store.PromoStore { basePrice: 10, discount: 4 }
pc4 = p2.get.cost(2)
bulk = store.calc.bulk(12, 5)
return { c1, c2, pc1, pPrice, pc2, pc3, pc4, bulk }
`;

  assertAllThreeEqual(
    mainSrc,
    { c1: 100, c2: 120, pc1: 45, pPrice: 25, pc2: 60, pc3: 75, pc4: 16, bulk: 60 },
    { virtualModules: { "./store": storeUnit } },
  );
});

// ============================================================================
// 3. Flat legacy module backward compatibility alongside unit modules
// ============================================================================
test("3. Existing flat .verin modules without unit remain 100% backward compatible", () => {
  const flatMod = `
const FLAT_K: int = 10
pure fn addTen(x: int): int { return x + FLAT_K }
`;
  const unitMod = `
unit umath

interface {
  pure fn double.val(x: int): int
}

impl {
  fn double.val { return x * 2 }
  pure fn secretHelper(x: int): int { return x + 999 }
}
`;
  const mainSrc = `
use ./flat
use ./umath
a = addTen(5)
b = flat.addTen(5)
c = umath.double.val(a)
return { a, b, c }
`;
  assertAllThreeEqual(
    mainSrc,
    { a: 15, b: 15, c: 30 },
    { virtualModules: { "./flat": flatMod, "./umath": unitMod } },
  );
});

// ============================================================================
// 4. Visibility & private isolation compile errors (readonly, private, impl)
// ============================================================================
test("4. Visibility enforcement: readonly, private fields, and private impl helpers", () => {
  const vaultUnit = `
unit vault

interface {
  object Account {
    readonly balance: int = 0
    private pin: int = 1234
    label: str = "main"

    pure fn new(balance: int, pin: int): Account
    fn deposit(var self, n: int)
    pure fn check.pin(self, guess: int): bool
  }
}

impl {
  const SECRET_CAP: int = 5000
  pure fn clamp(n: int): int { return n < 0 ? 0 : n }

  fn Account.new {
    return Account { balance, pin, label: "ok" }
  }
  fn Account.deposit {
    self.balance += clamp(n)
  }
  fn Account.check.pin {
    return self.pin == guess
  }
}
`;

  // Positive: reading readonly & mutating public field works outside unit
  assertAllThreeEqual(
    `
use ./vault
a = vault.Account.new(100, 4321)
a.deposit(50)
a.label = "savings"
a2 = { ...a, label: "checking" }
return { bal: a.balance, ok: a.check.pin(4321), l1: a.label, l2: a2.label }
`,
    { bal: 150, ok: true, l1: "savings", l2: "checking" },
    { virtualModules: { "./vault": vaultUnit } },
  );

  // Negative 1: mutating readonly field via assignment outside unit
  assertCompileFails(
    `use ./vault\na = vault.Account.new(100, 4321)\na.balance = 999\nreturn a.balance`,
    /Cannot modify readonly field '.*balance'/,
    { virtualModules: { "./vault": vaultUnit } },
  );

  // Negative 2: mutating readonly field via `{ ...a, field: val }` outside unit
  assertCompileFails(
    `use ./vault\na = vault.Account.new(100, 4321)\nb = { ...a, balance: 999 }\nreturn b.balance`,
    /Cannot modify readonly field '.*balance'/,
    { virtualModules: { "./vault": vaultUnit } },
  );

  // Negative 3: reading private field outside unit
  assertCompileFails(
    `use ./vault\na = vault.Account.new(100, 4321)\nreturn a.pin`,
    /Cannot read private field '.*pin'/,
    { virtualModules: { "./vault": vaultUnit } },
  );

  // Negative 4: writing private field outside unit
  assertCompileFails(
    `use ./vault\na = vault.Account.new(100, 4321)\na.pin = 0\nreturn a.balance`,
    /Cannot modify private field '.*pin'/,
    { virtualModules: { "./vault": vaultUnit } },
  );

  // Negative 5: constructing struct literal with private field outside unit
  assertCompileFails(
    `use ./vault\na = vault.Account { balance: 10, pin: 9999 }\nreturn a.balance`,
    /Cannot initialize private field '.*pin'/,
    { virtualModules: { "./vault": vaultUnit } },
  );

  // Negative 6: calling private impl helper via unit namespace `vault.clamp(...)`
  assertCompileFails(
    `use ./vault\nreturn vault.clamp(5)`,
    /Cannot access private symbol 'clamp' of unit 'vault'/,
    { virtualModules: { "./vault": vaultUnit } },
  );

  // Negative 7: calling private impl helper flat `clamp(...)` (must NOT leak!)
  assertCompileFails(
    `use ./vault\nreturn clamp(5)`,
    /Cannot access private symbol 'clamp' of unit 'vault'/,
    { virtualModules: { "./vault": vaultUnit } },
  );

  // Negative 8: reading private impl const `vault.SECRET_CAP`
  assertCompileFails(
    `use ./vault\nreturn vault.SECRET_CAP`,
    /Cannot access private symbol 'SECRET_CAP' of unit 'vault'/,
    { virtualModules: { "./vault": vaultUnit } },
  );
});

// ============================================================================
// 5. Deferred body, immutable self, embedding, and nested `with` error tests
// ============================================================================
test("5. Compile errors: missing/mismatched deferred bodies, immutable self mutation, cyclic embedding, nested with", () => {
  // Missing deferred public fn body
  assertCompileFails(
    `unit m\ninterface { pure fn calc(x: int): int }\nimpl {}`,
    /Missing implementation body in 'impl \{ \.\.\. \}' for public function 'calc'/,
  );

  // Missing deferred struct method body
  assertCompileFails(
    `unit m\ninterface { object Box { v: int; pure fn get(self): int } }\nimpl {}`,
    /Missing implementation body in 'impl \{ \.\.\. \}' for struct method 'Box\.get'/,
  );

  // Signature mismatch: pure vs impure
  assertCompileFails(
    `unit m\ninterface { pure fn calc(x: int): int }\nimpl { fn calc(x: int): int { return x } }`,
    /Signature mismatch for 'calc'/,
  );

  // Signature mismatch: return type mismatch
  assertCompileFails(
    `unit m\ninterface { object Box { v: int; pure fn get(self): int } }\nimpl { pure fn Box.get(self): str { return "x" } }`,
    /Signature mismatch for 'Box\.get'/,
  );

  // Signature mismatch: var self vs self
  assertCompileFails(
    `unit m\ninterface { object Box { v: int; fn set(var self, n: int) } }\nimpl { fn Box.set(self, n: int) { return } }`,
    /Signature mismatch for 'Box\.set'/,
  );

  // Mutating field on immutable `self`
  assertCompileFails(
    `object Box { v: int; fn bad(self, n: int) { self.v = n } }\nb = Box { v: 1 }\nreturn b.v`,
    /Cannot mutate field 'Box\.v' on immutable 'self'/,
  );

  // Cyclic embedding
  assertCompileFails(
    `object A(B) { x: int }\nobject B(A) { y: int }\nreturn 1`,
    /Cyclic struct embedding/,
  );

  // Duplicate field in Child(Parent)
  assertCompileFails(
    `object A { x: int }\nobject B(A) { x: int }\nreturn 1`,
    /cannot redeclare field 'x' inherited from 'A'/,
  );

  // Nested `with` blocks rejected
  assertCompileFails(
    `struct A { x: int }\na = A { x: 1 }\nwith a {\n  with a {\n    y = .x\n  }\n}\nreturn a.x`,
    /Nested 'with' blocks are not allowed/,
  );
});

// ============================================================================
// 6. Struct invariants: runtime checks (3 engines + raw stripping) & provers
// ============================================================================
test("6. Struct invariants: runtime validation across 3 engines, --mode raw stripping, and Lean 4 / TLA+ / Z3 export", () => {
  const validSrc = `
object Range {
  lo: int
  hi: int
  invariant self.lo <= self.hi

  fn shift(var self, lo: int, hi: int) {
    // Temporarily violates invariant mid-method if checked eagerly; must check ONLY at exit!
    self.lo = lo
    self.hi = hi
  }
}

object BoundedRange(Range) {
  cap: int
  invariant self.hi <= self.cap
}

r = Range { lo: 1, hi: 5 }
r.shift(10, 20)
b = BoundedRange { lo: 2, hi: 8, cap: 10 }
b.shift(3, 9)
return { lo: r.lo, hi: r.hi, blo: b.lo, bhi: b.hi }
`;
  assertAllThreeEqual(validSrc, { lo: 10, hi: 20, blo: 3, bhi: 9 });

  // Invalid construction MUST fail in Safe WASM, Fast WASM, and LLVM Native!
  const invalidConstruct = `
struct Pos {
  v: int
  invariant self.v >= 0
}
p = Pos { v: -5 }
return p.v
`;
  const { wasm: badSafeWasm } = compile(invalidConstruct, { mode: "safe" });
  assert.throws(() => initMachine(badSafeWasm), InvariantViolationError);

  const { wasm: badFastWasm, checked: badChecked } = compile(invalidConstruct, { mode: "fast", runtime: "wasm-rt" });
  assert.throws(() => createWasmRtMachine(badFastWasm), /unreachable|Invariant/i);

  if (tc.available) {
    const dir = mkdtempSync(join(tmpdir(), "verin-tp7-inv-"));
    try {
      const exe = join(dir, "inv_fail");
      const driver = `#include "machine.h"
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  verin_machine_free(m);
  return 0;
}`;
      buildNativeBinary(badChecked, { mode: "fast", kind: "exe", outPath: exe, driverCSource: driver });
      const res = spawnSync(exe, { encoding: "utf8" });
      assert.notEqual(res.status, 0, "LLVM native binary must trap on struct invariant violation");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // Invalid `var self` exit MUST fail (including inherited child invariant!)
  const invalidMutate = `
object Range {
  lo: int
  hi: int
  invariant self.lo <= self.hi
  fn setLo(var self, lo: int) { self.lo = lo }
}
r = Range { lo: 1, hi: 5 }
r.setLo(99)
return r.lo
`;
  const { wasm: badMutSafe } = compile(invalidMutate, { mode: "safe" });
  assert.throws(() => initMachine(badMutSafe), InvariantViolationError);

  const { wasm: badMutFast } = compile(invalidMutate, { mode: "fast", runtime: "wasm-rt" });
  assert.throws(() => createWasmRtMachine(badMutFast), /unreachable|Invariant/i);

  // `--mode raw` strips struct invariant checks cleanly!
  const { wasm: rawSafe } = compile(invalidConstruct, { mode: "raw", runtime: "legacy" });
  assert.equal(initMachine(rawSafe).output, -5);
  const { wasm: rawFast } = compile(invalidConstruct, { mode: "raw", runtime: "wasm-rt" });
  const rawFm = createWasmRtMachine(rawFast, { mode: "raw" });
  try {
    assert.equal(rawFm.snapshot.output, -5);
  } finally {
    (rawFm as any).destroy?.();
  }

  // Formal prover exports: Lean 4, TLA+, Z3 SMT-LIB2
  const proverSrc = `
object Store {
  basePrice: int = 10
  invariant self.basePrice >= 0
}
object PromoStore(Store) {
  discount: int = 2
  invariant self.discount >= 0
}
var shop: PromoStore = PromoStore { basePrice: 20, discount: 5 }
state ready {
  on done -> finished
}
final state finished
`;
  const { checked: proverChecked } = compile(proverSrc);

  const lean = emitLean4(proverChecked, "ShopModel");
  assert.match(lean, /structure PromoStore where[\s\S]*basePrice : Int[\s\S]*discount : Int/);
  assert.match(lean, /def Store_invariant \(self : Store\) : Prop :=\s*\(self\.basePrice >= 0\)/);
  assert.match(lean, /def PromoStore_invariant \(self : PromoStore\) : Prop :=\s*\(self\.basePrice >= 0\) ∧ \(self\.discount >= 0\)/);
  assert.match(lean, /PromoStore_invariant ms\.ctx\.shop/);

  const tla = emitTlaPlus(proverChecked, "ShopSpec");
  assert.match(tla, /PromoStore == \[ basePrice : Int, discount : Int \]/);
  assert.match(tla, /PromoStore_Invariant\(self\) == \(\(self\.basePrice >= 0\)\) \/\\ \(\(self\.discount >= 0\)\)/);
  assert.match(tla, /PromoStore_Invariant\(shop\)/);

  const smt = emitSmtLib(proverChecked);
  assert.match(smt, /\(declare-datatypes \(\(PromoStore 0\)\) \(\(\(mk_PromoStore \(PromoStore_basePrice Int\) \(PromoStore_discount Int\)\)\)\)\)/);
  assert.match(smt, /\(define-fun PromoStore_invariant \(\(self PromoStore\)\) Bool \(and \(>= \(PromoStore_basePrice self\) 0\) \(>= \(PromoStore_discount self\) 0\)\)\)/);
  assert.match(smt, /\(PromoStore_invariant shop\)/);
});

// ============================================================================
// 7. Unified leading-`.` idiom: `with <target> { ... }` + `.Enum` + pipe `.`
// ============================================================================
test("7. Unified leading-dot: with unit, with struct, pipe preservation, and .Enum shorthand across all 6 contexts (3-engine parity)", () => {
  const orderUnit = `
unit orders

interface {
  const BASE_FEE: int = 5

  enum OrderStatus {
    Pending
    Paid
    Shipped
    Cancelled
  }

  object Order {
    status: OrderStatus = .Pending
    qty: int
    unitPrice: int
    items: list = []

    pure fn new(qty: int, unitPrice: int): Order
    fn set.status(var self, st: OrderStatus)
    pure fn get.total(self): int
  }

  pure fn status.code(st: OrderStatus): int
  pure fn next.status(st: OrderStatus): OrderStatus
}

impl {
  fn Order.new {
    return Order { status: .Pending, qty, unitPrice, items: [1, 3, 5, 2] }
  }
  fn Order.set.status {
    self.status = st
  }
  fn Order.get.total {
    return self.qty * self.unitPrice + BASE_FEE
  }
  fn status.code {
    return match st {
      .Pending => 0
      .Paid, .Shipped => 1
      .Cancelled => -1
    }
  }
  fn next.status {
    if st == .Pending { return .Paid }
    if .Paid == st { return .Shipped }
    return .Cancelled
  }
}
`;

  const mainSrc = `
use ./orders

// Typed local with .Enum shorthand
initSt: orders.OrderStatus = .Pending

// with unit namespace
with orders {
  o = .Order.new(3, 20)
  fee = .BASE_FEE
  c0 = .status.code(.Pending)
  nxt = .next.status(initSt)
}

// with struct variable (methods, field mutation, .Enum, AND pipe subject preservation!)
with o {
  .set.status(.Paid)
  .qty += 2
  bigSum = .items |> where(. > 2) |> sum
  isPaid = .status == .Paid
  .status = .Shipped
  tot = .get.total()
}

// Copy-with-update via universal spread works alongside 'with' target blocks!
o2 = { ...o, qty: 10, status: .Cancelled }
cShip = orders.status.code(o.status)
cCanc = orders.status.code(o2.status)
isNxtPaid = nxt == .Paid
return { fee, c0, bigSum, isPaid, tot, tot2: o2.get.total(), cShip, cCanc, isNxtPaid }
`;

  assertAllThreeEqual(
    mainSrc,
    {
      fee: 5,
      c0: 0,
      bigSum: 8,
      isPaid: true,
      tot: 105,
      tot2: 205,
      cShip: 1,
      cCanc: -1,
      isNxtPaid: true,
    },
    { virtualModules: { "./orders": orderUnit } },
  );
});

// ============================================================================
// 8. Field punning (struct lit, struct with, record lit, match arm record)
// ============================================================================
test("8. Struct and record field punning across all 3 engines", () => {
  const src = `
struct Item {
  taxRate: float = 0.08
  basePrice: int
  qty: int
}

taxRate = 0.1
basePrice = 40
qty = 3
it = Item { taxRate, basePrice, qty }

basePrice = 50
it2 = { ...it, basePrice }

raw = it.basePrice * it.qty
total = it2.basePrice * it2.qty
pair = match qty {
  3 => { raw, total }
  _ => { raw: 0, total: 0 }
}
return { raw: pair.raw, total: pair.total, rate: it2.taxRate }
`;
  assertAllThreeEqual(src, { raw: 120, total: 150, rate: 0.1 });
});

// ============================================================================
// 9. Durable statechart `var` struct with `var self` method + `transact` CoW
// ============================================================================
test("9. Durable statechart var struct with var self method and transact rollback (3-engine parity)", () => {
  const src = `
object Wallet {
  cents: int = 0
  invariant self.cents >= 0

  pure fn new(cents: int): Wallet { return Wallet { cents } }
  fn add(var self, n: int) { self.cents += n }
  pure fn get(self): int { return self.cents }
}

var w: Wallet = Wallet.new(100)

state open {
  entry {
    w.add(50)
    r = transact {
      w.add(999)
      rollback "abort"
    }
    -> done(w.get())
  }
}
final state done(out)
`;
  assertAllThreeEqual(src, 150);
});

// ============================================================================
// 10. `verin fmt` formatting roundtrip + idempotency on TP7-slim syntax
// ============================================================================
test("10. formatVerin roundtrip and idempotency on full TP7-slim syntax", () => {
  const messy = `
/// Retail store pricing unit.
unit store

interface {
enum Tier {
Basic
Pro
}

struct Store {
readonly taxRate: float = 0.08
private secret: int = 1
basePrice: int
invariant self.basePrice >= 0

pure fn new(taxRate: float, basePrice: int): Store
pure fn get.cost(self, qty: int): int
fn set.price(var self, price: int)
}

struct PromoStore(Store) {
discount: int = 0
pure fn get.cost(self, qty: int): int
}
}

impl {
fn Store.new {
return Store { taxRate, basePrice }
}
fn Store.get.cost {
return self.basePrice * qty
}
fn Store.set.price {
self.basePrice = price
}
fn PromoStore.get.cost {
raw = super.get.cost(qty) - self.discount
return raw > 0 ? raw : 0
}
}

s = Store.new(0.08, 25)
with s {
.set.price(30)
c = .get.cost(4)
}
t: Tier = .Pro
return { c, t }
`;
  const formatted1 = formatVerin(messy);
  const formatted2 = formatVerin(formatted1);
  assert.equal(formatted1, formatted2, "formatVerin must be idempotent");
  assert.ok(formatted1.includes("interface {"));
  assert.ok(formatted1.includes("    readonly taxRate: float = 0.08"));
  assert.ok(formatted1.includes("    invariant self.basePrice >= 0"));
  assert.ok(formatted1.includes("  object PromoStore(Store) {"));
  assert.ok(formatted1.includes("  fn Store.new {"));
  assert.ok(formatted1.includes("  .set.price(30)"));
  // Formatted code must also compile & run cleanly!
  assertAllThreeEqual(formatted1, { c: 120, t: 1 });
});

// ============================================================================
// 11. Strict TP7 interface rules, omitted-sig errors, and /// docgen/doctests
// ============================================================================
test("11. Strict TP7 interface enforcement, omitted-signature errors, and /// docgen + doctests", () => {
  // Error 1: unit without interface { ... }
  assertCompileFails(
    `unit m\nimpl { pure fn f(x: int): int { return x } }`,
    /Unit 'm' requires an 'interface \{ \.\.\. \}' block/,
  );

  // Error 2: stray declaration outside interface/impl in unit file
  assertCompileFails(
    `unit m\nconst LEAK: int = 1\ninterface {}\nimpl {}`,
    /Declaration 'const LEAK' in unit 'm' must be inside 'interface \{ \.\.\. \}'/,
  );

  // Error 3: inline body on fn inside interface { ... }
  assertCompileFails(
    `unit m\ninterface {\n  pure fn bad(x: int): int { return x }\n}\nimpl {}`,
    /inside 'interface \{ \.\.\. \}' must be signature-only/,
  );

  // Error 4: inline body on struct method inside interface { ... }
  assertCompileFails(
    `unit m\ninterface {\n  object S {\n    v: int\n    pure fn get(self): int { return self.v }\n  }\n}\nimpl {}`,
    /inside 'interface \{ \.\.\. \}' must be signature-only/,
  );

  // Error 5: interface { ... } without unit <name>
  assertCompileFails(
    `interface {\n  const K: int = 1\n}`,
    /'interface \{ \.\.\. \}' block requires a 'unit <name>' declaration/,
  );

  // Error 6: private helper in impl { ... } omitting signature
  assertCompileFails(
    `unit m\ninterface {}\nimpl {\n  fn secretHelper { return 1 }\n}`,
    /Private function 'secretHelper' in 'impl \{ \.\.\. \}' omits its parameter list/,
  );

  // Error 7: pure mismatch on omitted-sig impl body when interface fn is impure
  assertCompileFails(
    `unit m\ninterface {\n  fn bump(x: int): int\n}\nimpl {\n  pure fn bump { return x + 1 }\n}`,
    /Function 'bump' is marked 'pure' in 'impl \{ \.\.\. \}' but not in 'interface \{ \.\.\. \}'/,
  );

  // Positive: /// doc comments on unit, interface, struct, methods, and public fn
  const docUnit = `
/// Retail billing unit for calculating order totals.
unit billing

/// Public billing API with doctest:
/// \`\`\`verin
/// return 40 + 2
/// \`\`\`
interface {
  /// Immutable line item with validated price.
  object LineItem {
    readonly sku: str
    price: int
    invariant self.price >= 0

    /// Construct a validated line item.
    pure fn new(sku: str, price: int): LineItem
    /// Update item price in place.
    fn set.price(var self, next: int)
  }

  /// Apply a flat discount, clamped at zero.
  pure fn apply.discount(amount: int, off: int): int
}

impl {
  fn LineItem.new {
    return LineItem { sku, price }
  }
  fn LineItem.set.price {
    self.price = next
  }
  fn apply.discount {
    d = amount - off
    return d > 0 ? d : 0
  }
}

item = LineItem.new("SKU-1", 50)
item.set.price(45)
return apply.discount(item.price, 5)
`;
  const { checked } = compile(docUnit);
  const md = generateMarkdownDocs(checked, "Billing Unit");
  assert.ok(md.includes("## Unit `billing`"), "docgen should emit Unit heading");
  assert.ok(md.includes("Retail billing unit for calculating order totals."), "docgen should include unit doc");
  assert.ok(md.includes("Public billing API with doctest:"), "docgen should include interface doc");
  assert.ok(md.includes("### `object LineItem`"), "docgen should emit Object section");
  assert.ok(md.includes("Immutable line item with validated price."), "docgen should include struct doc");
  assert.ok(md.includes("| `new` | pure | `(sku: str, price: int): LineItem` | Construct a validated line item. |"), "docgen should include static method doc & sig");
  assert.ok(md.includes("| `set.price` | fn | `(var self: LineItem, next: int)` | Update item price in place. |"), "docgen should include var self method doc & sig");
  assert.ok(md.includes("| `apply.discount` | `(amount: int, off: int): int` | Apply a flat discount, clamped at zero. |"), "docgen should include public dotted fn doc");

  const doctests = extractDoctests(checked);
  assert.equal(doctests.length, 1);
  assert.equal(doctests[0]!.source, "return 40 + 2");
  assertAllThreeEqual(docUnit, 40);
});

test("12. CoW struct self-update aliasing soundness & struct typed-array fields (3-engine parity)", () => {
  const src = `
struct Boxed {
  x: int
  y: int
  nums: u32[]
  bytes: u8[]
}

fn idBox(b: Boxed): Boxed {
  return b
}

fn mutBoth(var a: Boxed, b: Boxed): int {
  a.x = 77
  return b.x * 1000 + a.x
}

fn bump(var self: Boxed, v: int) {
  self.x = self.x + v
  self.nums.push(v)
  self.bytes.push(v & 255)
}

a = Boxed { x: 1, y: 2, nums: u32[4], bytes: u8[2] }
a.nums[0] = 10
a.nums[1] = 20
a.bytes[0] = 7
a.bytes[1] = 9
// Unaliased in-place self-updates
bump(a, 5)
bump(a, 6)
// Copy aliasing: mutating a MUST NOT mutate b!
b = a
a.x = 99
// Atomic multi-field swap via spread update
a = { ...a, x: a.y, y: a.x }
// Returning param via idBox MUST NOT allow caller mutation to corrupt c!
c = idBox(a)
a.x = 500
// Passing same struct to mutptr + by-value arg MUST NOT alias!
aliasedRes = mutBoth(a, a)
sum = a.nums[0] + a.nums[1] + a.nums[4] + a.nums[5] + a.bytes[0] + a.bytes[1] + a.bytes[2] + a.bytes[3]
return b.x + c.x * 100 + a.y * 10000 + aliasedRes + sum + a.nums.len * 10
`;
  // Trace expected:
  // after bump(a,5), bump(a,6): a.x = 12, a.y = 2, nums=[10,20,0,0,5,6] (len=6), bytes=[7,9,5,6]
  // b = a => b.x = 12
  // a.x = 99 => a={99, 2}
  // swap => a={2, 99}
  // c = idBox(a) => c.x = 2
  // a.x = 500 => a={500, 99}
  // mutBoth(a, a): b.x=500, a.x=77 => aliasedRes = 500077
  // sum = 10 + 20 + 5 + 6 + 7 + 9 + 5 + 6 = 68
  // total = 12 + 2*100 + 99*10000 + 500077 + 68 + 60 = 12 + 200 + 990000 + 500077 + 128 = 1490417
  assertAllThreeEqual(src, 1490417);
});
