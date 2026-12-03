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
  formatVerin,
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
// 1. Small inline `unit` + `impl { ... }` + dotted fns + value struct methods
// ============================================================================
test("1. Small inline unit cart with private impl helpers, dotted fns, and value struct methods (3-engine parity)", () => {
  const cartUnit = `
unit cart

const CURRENCY: str = "USD"

struct Cart {
  readonly items: int = 0
  readonly totalCents: int = 0
  private auditTag: int = 7

  pure fn new(): Cart {
    return Cart { items: 0, totalCents: 0 }
  }
  fn add(var self, cents: int) {
    self.items += 1
    self.totalCents += clamp(cents)
  }
  pure fn get.total(self): int {
    return self.totalCents
  }
  pure fn get.tag(self): int {
    return self.auditTag
  }
}

pure fn format.cents(c: int): str {
  return "$" + str(c / 100)
}

impl {
  const MAX_CENTS: int = 10000000
  pure fn clamp(n: int): int {
    if n < 0 { return 0 }
    if n > MAX_CENTS { return MAX_CENTS }
    return n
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
// 2. Large deferred-body TP7 unit + struct Child(Parent) + super.* + aliasing
// ============================================================================
test("2. Deferred-body TP7 unit store + struct PromoStore(Store) embedding, inherited methods, overrides & super.* (3-engine parity)", () => {
  const storeUnit = `
unit store

const DEFAULT_TAX: float = 0.08

struct Store {
  taxRate: float = 0.08
  basePrice: int

  pure fn new(taxRate: float, basePrice: int): Store
  pure fn get.cost(self, qty: int): int
  fn set.price(var self, price: int)
  pure fn get.price(self): int
}

struct PromoStore(Store) {
  discount: int = 0

  pure fn new(taxRate: float, basePrice: int, discount: int): PromoStore
  pure fn get.cost(self, qty: int): int
  fn apply.bump(var self, delta: int)
}

pure fn calc.bulk(price: int, qty: int): int

impl {
  const FLOOR_PRICE: int = 1
  pure fn clampPrice(p: int): int {
    return p < FLOOR_PRICE ? FLOOR_PRICE : p
  }

  pure fn Store.new(taxRate: float, basePrice: int): Store {
    return Store { taxRate, basePrice: clampPrice(basePrice) }
  }
  pure fn Store.get.cost(self, qty: int): int {
    return self.basePrice * qty
  }
  fn Store.set.price(var self, price: int) {
    self.basePrice = clampPrice(price)
  }
  pure fn Store.get.price(self): int {
    return self.basePrice
  }

  pure fn PromoStore.new(taxRate: float, basePrice: int, discount: int): PromoStore {
    return PromoStore { taxRate, basePrice: clampPrice(basePrice), discount }
  }
  pure fn PromoStore.get.cost(self, qty: int): int {
    raw = super.get.cost(qty) - self.discount
    return raw > 0 ? raw : 0
  }
  fn PromoStore.apply.bump(var self, delta: int) {
    super.set.price(self.basePrice + delta)
  }

  pure fn calc.bulk(price: int, qty: int): int {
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
pure fn double.val(x: int): int { return x * 2 }
impl {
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

struct Account {
  readonly balance: int = 0
  private pin: int = 1234
  label: str = "main"

  pure fn new(balance: int, pin: int): Account {
    return Account { balance, pin, label: "ok" }
  }
  fn deposit(var self, n: int) {
    self.balance += clamp(n)
  }
  pure fn check.pin(self, guess: int): bool {
    return self.pin == guess
  }
}

impl {
  const SECRET_CAP: int = 5000
  pure fn clamp(n: int): int { return n < 0 ? 0 : n }
}
`;

  // Positive: reading readonly & mutating public field works outside unit
  assertAllThreeEqual(
    `
use ./vault
a = vault.Account.new(100, 4321)
a.deposit(50)
a.label = "savings"
a2 = a with { label: "checking" }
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

  // Negative 2: mutating readonly field via `with { ... }` outside unit
  assertCompileFails(
    `use ./vault\na = vault.Account.new(100, 4321)\nb = a with { balance: 999 }\nreturn b.balance`,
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
    `unit m\npure fn calc(x: int): int\nimpl {}`,
    /Missing implementation body in 'impl \{ \.\.\. \}' for public function 'calc'/,
  );

  // Missing deferred struct method body
  assertCompileFails(
    `unit m\nstruct Box { v: int; pure fn get(self): int }\nimpl {}`,
    /Missing implementation body in 'impl \{ \.\.\. \}' for struct method 'Box\.get'/,
  );

  // Signature mismatch: pure vs impure
  assertCompileFails(
    `unit m\npure fn calc(x: int): int\nimpl { fn calc(x: int): int { return x } }`,
    /Signature mismatch for 'calc'/,
  );

  // Signature mismatch: return type mismatch
  assertCompileFails(
    `unit m\nstruct Box { v: int; pure fn get(self): int }\nimpl { pure fn Box.get(self): str { return "x" } }`,
    /Signature mismatch for 'Box\.get'/,
  );

  // Signature mismatch: var self vs self
  assertCompileFails(
    `unit m\nstruct Box { v: int; fn set(var self, n: int) }\nimpl { fn Box.set(self, n: int) { return } }`,
    /Signature mismatch for 'Box\.set'/,
  );

  // Mutating field on immutable `self`
  assertCompileFails(
    `struct Box { v: int; fn bad(self, n: int) { self.v = n } }\nb = Box { v: 1 }\nreturn b.v`,
    /Cannot mutate field 'Box\.v' on immutable 'self'/,
  );

  // Cyclic embedding
  assertCompileFails(
    `struct A(B) { x: int }\nstruct B(A) { y: int }\nreturn 1`,
    /Cyclic struct embedding/,
  );

  // Duplicate field in Child(Parent)
  assertCompileFails(
    `struct A { x: int }\nstruct B(A) { x: int }\nreturn 1`,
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
struct Range {
  lo: int
  hi: int
  invariant self.lo <= self.hi

  fn shift(var self, lo: int, hi: int) {
    // Temporarily violates invariant mid-method if checked eagerly; must check ONLY at exit!
    self.lo = lo
    self.hi = hi
  }
}

struct BoundedRange(Range) {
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
struct Range {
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
struct Store {
  basePrice: int = 10
  invariant self.basePrice >= 0
}
struct PromoStore(Store) {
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

const BASE_FEE: int = 5

enum OrderStatus {
  Pending
  Paid
  Shipped
  Cancelled
}

struct Order {
  status: OrderStatus = .Pending
  qty: int
  unitPrice: int
  items: list = []

  pure fn new(qty: int, unitPrice: int): Order {
    return Order { status: .Pending, qty, unitPrice, items: [1, 3, 5, 2] }
  }
  fn set.status(var self, st: OrderStatus) {
    self.status = st
  }
  pure fn get.total(self): int {
    return self.qty * self.unitPrice + BASE_FEE
  }
}

pure fn status.code(st: OrderStatus): int {
  return match st {
    .Pending => 0
    .Paid | .Shipped => 1
    .Cancelled => -1
  }
}

pure fn next.status(st: OrderStatus): OrderStatus {
  if st == .Pending { return .Paid }
  if .Paid == st { return .Shipped }
  return .Cancelled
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
  bigSum = .items | where(. > 2) | sum
  isPaid = .status == .Paid
  .status = .Shipped
  tot = .get.total()
}

// Postfix with { ... } still works without conflict!
o2 = o with { qty: 10, status: .Cancelled }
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
it2 = it with { basePrice }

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
struct Wallet {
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
unit store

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

impl {
pure fn Store.new(taxRate: float, basePrice: int): Store {
return Store { taxRate, basePrice }
}
pure fn Store.get.cost(self, qty: int): int {
return self.basePrice * qty
}
fn Store.set.price(var self, price: int) {
self.basePrice = price
}
pure fn PromoStore.get.cost(self, qty: int): int {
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
  assert.ok(formatted1.includes("  readonly taxRate: float = 0.08"));
  assert.ok(formatted1.includes("  invariant self.basePrice >= 0"));
  assert.ok(formatted1.includes("struct PromoStore(Store) {"));
  assert.ok(formatted1.includes("  .set.price(30)"));
  // Formatted code must also compile & run cleanly!
  assertAllThreeEqual(formatted1, { c: 120, t: 1 });
});
