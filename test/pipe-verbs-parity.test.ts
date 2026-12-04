import test from "node:test";
import assert from "node:assert/strict";
import { benchmarkVerin, runSource } from "../src/index.ts";
import { LspServer } from "../src/lsp.ts";

test("3-engine bit-for-bit parity across ergonomic pipe verbs and field selectors", async () => {
  const src = `
machine PipeParity {
  final state ready {}

  view run() {
    rows = [
      { id: "a", svc: "auth", ms: 20, ok: true },
      { id: "b", svc: "api",  ms: 40, ok: false },
      { id: "a", svc: "auth", ms: 60, ok: true },
      { id: "c", svc: "db",   ms: 80, ok: false }
    ]
    nums = [10, 20, 30, 40]
    empty = []
    dyn_key = "svc"
    return {
      sum_dot: rows |> sum(.ms),
      sum_str: rows |> sum("ms"),
      avg_dot: rows |> avg(.ms),
      avg_str: rows |> avg("ms"),
      mean_nums: nums |> mean,
      avg_empty: empty |> avg,
      min_dot: rows |> min(.ms),
      min_str: rows |> min("ms"),
      max_dot: rows |> max(.ms),
      max_str: rows |> max("ms"),
      min_str_val: ["pear", "apple", "fig"] |> min,
      max_str_val: ["pear", "apple", "fig"] |> max,
      cnt_all: rows |> count,
      cnt_pred: rows |> count(.ok),
      cnt_gt50: rows |> count(.ms >= 60),
      first_item: nums |> first,
      last_item: nums |> last,
      first_two: nums |> first(2),
      last_two: nums |> last(2),
      first_empty: empty |> first,
      last_empty: empty |> last,
      skip_two: nums |> skip(2),
      pluck_dot: rows |> pluck(.id),
      pluck_str: rows |> pluck("svc"),
      pluck_dyn: rows |> pluck(dyn_key),
      uniq_vals: [1, 2, 1, 3, 2] |> unique,
      uniq_dot: rows |> unique(.id) |> pluck(.ms),
      uniq_str: rows |> unique("svc") |> pluck("svc"),
      flattened: [[1, 2], [3], 4] |> flatten,
      compacted: [1, null, 2, null, 3] |> compact
    }
  }
}
`;

  const report = benchmarkVerin(src, {
    view: "run",
    args: [],
    iters: 5,
    warmup: 1,
  });

  assert.equal(report.engines.length, 3, `expected all 3 engines, got: ${JSON.stringify(report.engines)}`);
  assert.equal(report.allParityOk, true, `expected 3-engine bit-for-bit parity: ${JSON.stringify(report.engines)}`);

  const out = report.expectedResult as Record<string, unknown>;
  assert.equal(out.sum_dot, 200);
  assert.equal(out.sum_str, 200);
  assert.equal(out.avg_dot, 50);
  assert.equal(out.avg_str, 50);
  assert.equal(out.mean_nums, 25);
  assert.equal(out.avg_empty, null);
  assert.equal(out.min_dot, 20);
  assert.equal(out.min_str, 20);
  assert.equal(out.max_dot, 80);
  assert.equal(out.max_str, 80);
  assert.equal(out.min_str_val, "apple");
  assert.equal(out.max_str_val, "pear");
  assert.equal(out.cnt_all, 4);
  assert.equal(out.cnt_pred, 2);
  assert.equal(out.cnt_gt50, 2);
  assert.equal(out.first_item, 10);
  assert.equal(out.last_item, 40);
  assert.deepEqual(out.first_two, [10, 20]);
  assert.deepEqual(out.last_two, [30, 40]);
  assert.equal(out.first_empty, null);
  assert.equal(out.last_empty, null);
  assert.deepEqual(out.skip_two, [30, 40]);
  assert.deepEqual(out.pluck_dot, ["a", "b", "a", "c"]);
  assert.deepEqual(out.pluck_str, ["auth", "api", "auth", "db"]);
  assert.deepEqual(out.pluck_dyn, ["auth", "api", "auth", "db"]);
  assert.deepEqual(out.uniq_vals, [1, 2, 3]);
  assert.deepEqual(out.uniq_dot, [20, 40, 80]);
  assert.deepEqual(out.uniq_str, ["auth", "api", "db"]);
  assert.deepEqual(out.flattened, [1, 2, 3, 4]);
  assert.deepEqual(out.compacted, [1, 2, 3]);
});

test("pipe reflex aliases work directly and remaining JS/SQL habits emit reflex hints", () => {
  // Zero-ambiguity aliases (#7 Tier 1) now execute cleanly without retry turns
  assert.deepEqual(runSource(`return [1, 2, 3] |> filter(. > 1)`).output, [2, 3]);
  assert.deepEqual(runSource(`return [1, 2, 2, 1] |> distinct`).output, [1, 2]);
  assert.deepEqual(runSource(`return [1, 2, 3, 4] |> offset(1) |> limit(2)`).output, [2, 3]);

  // Remaining non-aliased JS/SQL habits still emit zero-token-cost reflex hints
  const cases: Array<[string, string]> = [
    [`[{a: 1}] |> groupBy("a")`, "group"],
    [`[{a: 1}] |> sortBy("a")`, "sort"],
    [`[1, 2] |> reduce(0)`, "sum / min / max / avg"],
  ];
  for (const [expr, expectedHint] of cases) {
    const src = `out = ${expr}\noutput out\n`;
    assert.throws(
      () => runSource(src),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        return msg.includes("hint:") && msg.includes(expectedHint);
      },
      `expected reflex hint containing '${expectedHint}' for: ${expr}`,
    );
  }
});

test("LSP pipe completions advertise ergonomic verbs", () => {
  const lsp = new LspServer(() => {});
  const uri = "file:///tmp/pipes.verin";
  const text = `xs = [1, 2, 3]\ny = xs |> \n`;
  lsp.handleMessage({ jsonrpc: "2.0", method: "textDocument/didOpen", params: { textDocument: { uri, text } } });
  const resp = lsp.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "textDocument/completion",
    params: { textDocument: { uri }, position: { line: 1, character: 10 } },
  });
  const items = Array.isArray(resp?.result) ? resp.result : resp?.result?.items ?? [];
  const labels = new Set<string>(items.map((item: any) => item.label));
  for (const verb of ["avg", "mean", "count", "first", "last", "pluck", "skip", "unique", "flatten", "compact", "omit"]) {
    assert.ok(labels.has(verb), `expected LSP pipe completion to include '${verb}'`);
  }
});

test("variadic path.join, sort(k1, k2), omit/select (.field and string), and fs.glob / fs.glob.batch", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { compile, createLiveMachine } = await import("../src/index.ts");

  const pureSrc = `
view run(): record {
  rows = [
    { name: "b", score: 10, secret: "x", raw: 1 },
    { name: "a", score: 10, secret: "y", raw: 2 },
    { name: "c", score: 20, secret: "z", raw: 3 }
  ]
  return {
    joined3: path.join("src", "core", "ledger.ts"),
    joined4: path.join("/var", "log", "app", "out.ndjson"),
    omitted_list: rows |> omit("secret", "raw"),
    omitted_dot: rows |> omit(.secret, .raw),
    omitted_rec: { a: 1, b: 2, c: 3 } |> omit(.b),
    selected_dot: rows |> select(.name, .score),
    selected_rec: { a: 1, b: 2, c: 3 } |> select(.a, "c")
  }
}

final state ready {}
`;
  const rep = benchmarkVerin(pureSrc, { view: "run", args: [], iters: 5, warmup: 1 });
  assert.equal(rep.allParityOk, true);
  const r = rep.expectedResult as any;
  assert.equal(r.joined3, "src/core/ledger.ts");
  assert.equal(r.joined4, "/var/log/app/out.ndjson");
  assert.deepEqual(r.omitted_list, [{ name: "b", score: 10 }, { name: "a", score: 10 }, { name: "c", score: 20 }]);
  assert.deepEqual(r.omitted_dot, r.omitted_list);
  assert.deepEqual(r.omitted_rec, { a: 1, c: 3 });
  assert.deepEqual(r.selected_dot, r.omitted_list);
  assert.deepEqual(r.selected_rec, { a: 1, c: 3 });

  // Variadic multi-key sort (both .field and "field" forms)
  const sortRes = runSource(`
    rows = [
      { name: "b", score: 10 },
      { name: "a", score: 10 },
      { name: "c", score: 20 }
    ]
    return {
      by_dot: rows |> sort(-.score, .name) |> pluck(.name),
      by_str: rows |> sort("-score", "name") |> pluck(.name)
    }
  `);
  const sortOut = sortRes.snapshot.output as any;
  assert.deepEqual(sortOut.by_dot, ["c", "a", "b"]);
  assert.deepEqual(sortOut.by_str, ["c", "a", "b"]);

  // Variadic fs.glob, list fs.glob([...]), and fs.glob.batch
  const tmp = mkdtempSync(join(tmpdir(), "verin-glob-var-"));
  try {
    mkdirSync(join(tmp, "a"));
    mkdirSync(join(tmp, "b"));
    writeFileSync(join(tmp, "a", "one.txt"), "1");
    writeFileSync(join(tmp, "b", "two.json"), "{}");
    const globSrc = `
use fs
return {
  var_glob: fs.glob("a/*.txt", "b/*.json", "a/*.txt"),
  list_glob: fs.glob(["b/*.json", "a/*.txt"]),
  batch_glob: fs.glob.batch(["a/*.txt", "b/*.json"])
}
`;
    const m = createLiveMachine(compile(globSrc).wasm, {}, { cwd: tmp, allowCaps: ["fs:ro"] });
    const g = m.snapshot.output as any;
    assert.deepEqual(g.var_glob, ["a/one.txt", "b/two.json"]);
    assert.deepEqual(g.list_glob, ["a/one.txt", "b/two.json"]);
    assert.equal(g.batch_glob.failed.length, 0);
    assert.deepEqual(g.batch_glob.ok, [
      { input: "a/*.txt", value: ["a/one.txt"] },
      { input: "b/*.json", value: ["b/two.json"] },
    ]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("bare function references in pipes (|> map(fn), |> where(pred), |> map(int), |> map(json.decode)) have 3-engine parity and AX hints catch fn(...) and # comments", () => {
  const src = `
fn double(x: int): int = x * 2
fn is_big(x: int): bool = x >= 6

view run(): record {
  nums = ["1", "3", "5"] |> map(int) |> map(double) |> where(is_big)
  objs = ["{\\"v\\":10}", "{\\"v\\":20}"] |> map(json.decode) |> pluck(.v)
  return { nums: nums, objs: objs }
}

final state ready {}
`;
  const rep = benchmarkVerin(src, { view: "run", args: [], iters: 5, warmup: 1 });
  assert.equal(rep.allParityOk, true);
  assert.deepEqual(rep.expectedResult, { nums: [6, 10], objs: [10, 20] });

  assert.throws(
    () => runSource(`return [1, 2] |> map(fn(x) { x + 1 })`),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      return msg.includes("Inline 'fn(...) { ... }' lambdas are not supported") && msg.includes("map(myFn)");
    },
  );

  assert.throws(
    () => runSource(`# python comment\nreturn 1`),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      return msg.includes("Verin uses '//' for line comments");
    },
  );
});
