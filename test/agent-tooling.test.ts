import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import {
  autoFixVerin,
  compile,
  enrichDiagnostic,
  extractInterfaceData,
  generateInterfaceSummary,
} from "../src/index.ts";

const CLI_PATH = resolve(import.meta.dirname, "../src/cli.ts");

function runCli(args: string[]) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: "utf8",
    timeout: 30_000,
  });
}

test("1. generateInterfaceSummary & verin doc --interface <file> emit compact signature-only API with zero impl leakage", () => {
  const unitSrc = `
/// Retail store pricing unit.
unit store

interface {
  const DEFAULT_TAX: float = 0.08

  enum Tier {
    Basic
    Pro
  }

  /// Validated store record.
  struct Store {
    readonly taxRate: float = 0.08
    private secretKey: int = 42
    basePrice: int
    invariant self.basePrice >= 0

    /// Construct a new store.
    pure fn new(taxRate: float, basePrice: int): Store
    pure fn get.cost(self, qty: int): int
    fn set.price(var self, price: int)
  }

  struct PromoStore(Store) {
    discount: int = 0
    pure fn get.cost(self, qty: int): int
  }

  /// Compute bulk order total.
  pure fn calc.bulk(price: int, qty: int): int
}

impl {
  const HIDDEN_SECRET_CONST: int = 9999
  pure fn hiddenHelper(x: int): int { return x + HIDDEN_SECRET_CONST }
  fn Store.new { return Store { taxRate, basePrice } }
  fn Store.get.cost { return self.basePrice * qty }
  fn Store.set.price { self.basePrice = price }
  fn PromoStore.get.cost { return super.get.cost(qty) - self.discount }
  fn calc.bulk { return hiddenHelper(price * qty) }
}
`;
  const summary = generateInterfaceSummary(unitSrc, "store.verin");
  const lines = summary.trim().split("\n");
  assert.ok(lines.length <= 30, `Interface summary should stay compact (<= 30 lines), got ${lines.length}`);
  assert.ok(summary.includes("unit store"));
  assert.ok(summary.includes("/// Retail store pricing unit."));
  assert.ok(summary.includes("const DEFAULT_TAX: float"));
  assert.ok(summary.includes("enum Tier { Basic, Pro }"));
  assert.ok(summary.includes("struct Store {"));
  assert.ok(summary.includes("  readonly taxRate: float = ..."));
  assert.ok(summary.includes("  private secretKey: int = ..."));
  assert.ok(summary.includes("  invariant (1)"));
  assert.ok(summary.includes("  pure fn new(taxRate: float, basePrice: int): Store"));
  assert.ok(summary.includes("  fn set.price(var self, price: int)"));
  assert.ok(summary.includes("struct PromoStore(Store) {"));
  assert.ok(summary.includes("pure fn calc.bulk(price: int, qty: int): int"));
  // Must NOT leak private impl details or bodies!
  assert.ok(!summary.includes("HIDDEN_SECRET_CONST"));
  assert.ok(!summary.includes("hiddenHelper"));
  assert.ok(!summary.includes("super.get.cost"));

  // CLI: both flag-before-file and flag-after-file must work
  const dir = mkdtempSync(join(tmpdir(), "verin-doc-iface-"));
  try {
    const storePath = join(dir, "store.verin");
    const machinePath = join(dir, "gate.verin");
    writeFileSync(storePath, unitSrc, "utf8");
    writeFileSync(
      machinePath,
      `
/// Deployment approval gate.
input env: str = "prod"
accepts approve(by: str), reject(reason: str)
emits deployed(env: str)
view isProd: bool = env == "prod"
state pending {
  on approve(by) -> live
  after 5m -> expired
}
final state live
final state expired
`,
      "utf8",
    );

    const r1 = runCli(["doc", "--interface", storePath]);
    assert.equal(r1.status, 0, r1.stderr);
    assert.ok(r1.stdout.includes("unit store"));
    assert.ok(!r1.stdout.includes("hiddenHelper"));

    const r2 = runCli(["doc", storePath, "--interface"]);
    assert.equal(r2.status, 0, r2.stderr);
    assert.equal(r2.stdout, r1.stdout);

    // Directory mode
    const rDir = runCli(["doc", "--interface", dir]);
    assert.equal(rDir.status, 0, rDir.stderr);
    assert.ok(rDir.stdout.includes("// interface: gate.verin"));
    assert.ok(rDir.stdout.includes("accepts approve(by: str), reject(reason: str)"));
    assert.ok(rDir.stdout.includes("view isProd: bool"));
    assert.ok(rDir.stdout.includes("state pending { on approve; after 5m }"));
    assert.ok(rDir.stdout.includes("final state live"));
    assert.ok(rDir.stdout.includes("// interface: store.verin"));

    // JSON mode on directory
    const rJson = runCli(["doc", "--interface", dir, "--json"]);
    assert.equal(rJson.status, 0, rJson.stderr);
    const parsed = JSON.parse(rJson.stdout);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].file, "gate.verin");
    assert.equal(parsed[1].unit, "store");
    assert.equal(extractInterfaceData(unitSrc).structs.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("2. autoFixVerin fixes let, ===/!==, legacy bitwise, and JS/Python aliases without touching strings or comments", () => {
  const broken = `
// Keep comment: let a === b && s.startsWith("x")
let name = "let x === 1; .startsWith(a)"
let mask = (flags & 0xff) << 2
let same = name.toLowerCase().startsWith("let") === true
let diff = mask !== 0
let items = [1, 2]
items.append(3)
let parsed = json.parse("{}")
return { mask, same, diff, n: len(items), parsed }
`;
  const { fixed, changed, changes } = autoFixVerin(broken);
  assert.equal(changed, true);
  assert.ok(changes.some((c) => c.kind === "let"));
  assert.ok(changes.some((c) => c.kind === "strict_eq"));
  assert.ok(changes.some((c) => c.kind === "bitwise"));
  assert.ok(changes.some((c) => c.kind === "method_alias"));

  // Comment & string literal preserved verbatim!
  assert.ok(fixed.includes('// Keep comment: let a === b && s.startsWith("x")'));
  assert.ok(fixed.includes('name = "let x === 1; .startsWith(a)"'));
  // Mechanical fixes applied in code
  assert.ok(fixed.includes("mask = (flags.and(0xff)).shl(2)"));
  assert.ok(fixed.includes('same = name.lower().starts("let") == true'));
  assert.ok(fixed.includes("diff = mask != 0"));
  assert.ok(fixed.includes("items.push(3)"));
  assert.ok(fixed.includes('parsed = json.decode("{}")'));

  // Add a `flags` binding and verify fixed source compiles cleanly!
  compile(`flags = 7\n${fixed}`);
});

test("3. autoFixVerin & verin check --fix generate missing deferred impl { ... } stubs for unit files", () => {
  const incompleteUnit = `
unit calc

interface {
  struct Counter {
    v: int = 0
    pure fn get(self): int
    fn reset(var self)
  }

  pure fn double.val(x: int): int
}

impl {
  fn Counter.get { return self.v }
}
`;
  const dir = mkdtempSync(join(tmpdir(), "verin-fix-stub-"));
  try {
    const file = join(dir, "calc.verin");
    writeFileSync(file, incompleteUnit, "utf8");

    // Before --fix: check --json fails with exact Expected/Try hint
    const before = runCli(["check", file, "--json"]);
    assert.notEqual(before.status, 0);
    const beforeJson = JSON.parse(before.stdout);
    assert.equal(beforeJson.ok, false);
    assert.equal(beforeJson.errors.length, 2);
    for (const e of beforeJson.errors) {
      assert.match(e.hint, /^Expected: .+; Try: .+$/);
      assert.ok(e.expected.length > 0);
      assert.ok(e.try.includes("verin check --fix"));
    }

    // Run `verin check --fix <file> --json`
    const after = runCli(["check", "--fix", file, "--json"]);
    assert.equal(after.status, 0, after.stdout + after.stderr);
    const afterJson = JSON.parse(after.stdout);
    assert.equal(afterJson.ok, true);
    assert.equal(afterJson.fixed, true);
    assert.equal(afterJson.changes.filter((c: any) => c.kind === "impl_stub").length, 2);

    const updated = readFileSync(file, "utf8");
    assert.ok(updated.includes("fn Counter.reset {"));
    assert.ok(updated.includes("fn double.val {"));
    assert.ok(updated.includes("return 0"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("4. verin check --json emits Expected/Try hints on parse, capability, unit, and race errors", () => {
  const samples = [
    `x = 1 === 2\nreturn x`,
    `data = fs.read("a.txt")\nreturn data`,
    `unit bad\nconst K: int = 1\nimpl {}`,
    `var hits = 0\nr = parallel { a = try { hits += 1; hits }; b = 2 }\nreturn r`,
  ];

  const dir = mkdtempSync(join(tmpdir(), "verin-hints-"));
  try {
    for (let i = 0; i < samples.length; i++) {
      const f = join(dir, `case_${i}.verin`);
      writeFileSync(f, samples[i]!, "utf8");
      const r = runCli(["check", f, "--json"]);
      assert.notEqual(r.status, 0, `case ${i} must fail check`);
      const parsed = JSON.parse(r.stdout);
      assert.equal(parsed.ok, false);
      assert.ok(parsed.errors.length >= 1);
      for (const err of parsed.errors) {
        assert.ok(typeof err.expected === "string" && err.expected.length > 0);
        assert.ok(typeof err.try === "string" && err.try.length > 0);
        assert.match(err.hint, /^Expected: .+; Try: .+$/);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Direct API check on enrichDiagnostic
  const e = enrichDiagnostic({
    severity: "error",
    message: "Capability 'net' is used without 'use net' declaration",
  });
  assert.equal(e.expected, "'use net' capability declaration");
  assert.equal(e.try, "add 'use net' near the top of the file");
  assert.equal(e.hint, "Expected: 'use net' capability declaration; Try: add 'use net' near the top of the file");
});
