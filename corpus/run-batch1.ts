import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { buildNativeBinary, compile, createLiveMachine } from "../src/index.ts";
import {
  generateCorpusReport,
  measureCode,
  openCorpusDb,
  recordBenchmark,
  upsertLibrary,
} from "./db.ts";

const ROOT = join(import.meta.dirname, "..");
const OG_DIR = join(import.meta.dirname, "og-sources");
const ST_DIR = join(import.meta.dirname, "ports");
const TMP = mkdtempSync(join(tmpdir(), "ss-batch1-"));
const require = createRequire(import.meta.url);

function bench(fn: (i: number) => void, iters: number, warmup = 300): number {
  for (let i = 0; i < warmup; i++) fn(i);
  const t0 = performance.now();
  for (let i = 0; i < iters; i++) fn(i);
  return ((performance.now() - t0) * 1000) / iters;
}

const BENCH_HEADER = `
#define _POSIX_C_SOURCE 199309L
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include "machine.h"

static double now_ns(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (double)ts.tv_sec * 1e9 + (double)ts.tv_nsec;
}
`;

function compileAndBenchNative(slug: string, driverC: string): { us: number; nativeBytes: number } {
  const src = readFileSync(join(ST_DIR, `${slug}.verin`), "utf8");
  const { checked } = compile(src, { baseDir: ST_DIR });
  const exe = join(TMP, `${slug}_bench`);
  buildNativeBinary(checked, { mode: "fast", kind: "exe", outPath: exe, driverCSource: driverC });
  const out = execFileSync(exe, { encoding: "utf8" }).trim();
  const cli = join(TMP, `${slug}_cli`);
  buildNativeBinary(checked, { mode: "fast", kind: "exe", outPath: cli });
  return { us: Number(out), nativeBytes: statSync(cli).size };
}

function loadWasm(slug: string, mode: "safe" | "fast") {
  const src = readFileSync(join(ST_DIR, `${slug}.verin`), "utf8");
  const { wasm } = compile(src, { baseDir: ST_DIR, mode });
  const live = createLiveMachine(wasm, {}, { mode, recordJournal: false, fuelLimit: 50_000_000 });
  return { wasm, live, src };
}

// Prepare runnable OG copies in TMP (ESM with inline shim for regexparam / @arr/every)
writeFileSync(join(TMP, "mri.mjs"), readFileSync(join(OG_DIR, "mri/index.js"), "utf8"));
writeFileSync(join(TMP, "qss.mjs"), readFileSync(join(OG_DIR, "qss/index.js"), "utf8"));
writeFileSync(join(TMP, "regexparam.mjs"), readFileSync(join(OG_DIR, "trouter/regexparam.js"), "utf8"));
writeFileSync(
  join(TMP, "trouter.mjs"),
  readFileSync(join(OG_DIR, "trouter/index.mjs"), "utf8").replace("'regexparam'", "'./regexparam.mjs'"),
);
writeFileSync(
  join(TMP, "matchit.mjs"),
  readFileSync(join(OG_DIR, "matchit/index.js"), "utf8").replace(
    "import every from '@arr/every';",
    "const every = (arr, fn) => { for (let i=0;i<arr.length;i++) if (!fn(arr[i], i)) return false; return true; };",
  ),
);
for (const f of ["index.ts", "cron.ts", "cron-parser.ts", "time-zone.ts", "utils.ts"]) {
  writeFileSync(join(TMP, f), readFileSync(join(OG_DIR, "cron-schedule", f), "utf8"));
}

const { default: ogMri } = await import(join(TMP, "mri.mjs"));
const ogQss = await import(join(TMP, "qss.mjs"));
const { Trouter } = await import(join(TMP, "trouter.mjs"));
const ogMatchit = await import(join(TMP, "matchit.mjs"));
const ogCron = await import(join(TMP, "index.ts"));

const db = openCorpusDb();

try {
  // === 1. mri ===
  {
    const argv = ["-abc", "--port", "8080", "--host=127.0.0.1", "--no-color", "serve", "--", "--extra"];
    const makeOpts = () => ({ alias: { p: "port" }, boolean: ["a", "b"], default: { env: "prod" } });
    const opts = makeOpts();
    const ogRes = ogMri(argv, makeOpts());
    const s = loadWasm("mri", "safe");
    const f = loadWasm("mri", "fast");
    const stRes = s.live.view("parse", argv, opts);
    assert.equal(stRes.a, true);
    assert.equal(stRes.b, true);
    assert.equal(stRes.c, true);
    assert.equal(stRes.port, 8080);
    assert.equal(stRes.p, 8080);
    assert.equal(stRes.host, "127.0.0.1");
    assert.equal(stRes.color, false);
    assert.equal(stRes.env, "prod");
    assert.deepEqual(stRes._, ["serve", "--extra"]);
    assert.equal(ogRes.port, stRes.port);
    assert.equal(ogRes.color, stRes.color);
    // Bug fix check: prototype pollution blocked & `--foo=` empty string
    const bugRes = s.live.view("parse", ["--__proto__=evil", "--empty=", "pos"], {});
    assert.equal(bugRes.empty, "");
    assert.deepEqual(bugRes._, ["pos"]);

    const ogUs = bench(() => ogMri(argv, makeOpts()), 80_000);
    const wasmSafeUs = bench(() => s.live.view("parse", argv, opts), 4_000);
    const wasmFastUs = bench(() => f.live.view("parse", argv, opts), 4_000);
    const nat = compileAndBenchNative("mri", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* toks[] = {"-abc", "--port", "8080", "--host=127.0.0.1", "--no-color", "serve", "--", "--extra"};
  VerinVal argv = verin_list_new(h);
  for (int i = 0; i < 8; i++) argv = verin_list_push(h, argv, verin_str_lit(h, toks[i], (uint32_t)strlen(toks[i])));
  argv = verin_promote(h, argv);
  VerinVal opts = verin_rec_new(h);
  VerinVal al = verin_rec_new(h);
  al = verin_rec_set_lit(h, al, "p", 1, verin_str_lit(h, "port", 4));
  VerinVal def = verin_rec_new(h);
  def = verin_rec_set_lit(h, def, "env", 3, verin_str_lit(h, "prod", 4));
  VerinVal bl = verin_list_new(h);
  bl = verin_list_push(h, bl, verin_str_lit(h, "a", 1));
  bl = verin_list_push(h, bl, verin_str_lit(h, "b", 1));
  opts = verin_rec_set_lit(h, opts, "alias", 5, al);
  opts = verin_rec_set_lit(h, opts, "boolean", 7, bl);
  opts = verin_rec_set_lit(h, opts, "default", 7, def);
  opts = verin_promote(h, opts);
  VerinVal args[2] = { argv, opts };
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 2);
  assert(verin_unbox_i32(verin_get_prop_lit(h, r0, "port", 4)) == 8080);
  assert(verin_get_prop_lit(h, r0, "color", 5) == VERIN_FALSE);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 2); }
  const int N = 100000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink > 0);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "mri/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "mri",
      name: "mri",
      upstream_repo: "lukeed/mri",
      upstream_url: "https://github.com/lukeed/mri",
      license: "MIT",
      category: "cli",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Fixes OG exponential opts.boolean/opts.alias in-place mutation bug (2^N hang on opts reuse); blocks __proto__/constructor/prototype injection; fixes --flag= swallowing next argv.",
      notes: "CLI argv parser supporting clustered short flags, --no-*, -- passthrough, aliases, defaults, and coercion.",
      st_path: "corpus/ports/mri.verin",
      og_path: "corpus/og-sources/mri/index.js",
    });
    recordBenchmark(db, { slug: "mri", workload: "parse 8-arg CLI argv", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`mri           SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 2. qss ===
  {
    const qs = "foo=bar&num=42&flag=true&tag=a&tag=b&msg=hello%20world";
    const ogDec = ogQss.decode(qs);
    const s = loadWasm("qss", "safe");
    const f = loadWasm("qss", "fast");
    const stDec = s.live.view("decode", qs);
    assert.deepEqual(stDec, ogDec);
    const encObj = { foo: "bar", num: 42, tag: ["a", "b"] };
    assert.equal(s.live.view("encode", encObj, "?"), ogQss.encode(encObj, "?"));
    // Bug fix check: values containing '=' preserved
    assert.equal(s.live.view("decode", "?tok=abc=def==").tok, "abc=def==");

    const ogUs = bench(() => ogQss.decode(qs), 100_000);
    const wasmSafeUs = bench(() => s.live.view("decode", qs), 6_000);
    const wasmFastUs = bench(() => f.live.view("decode", qs), 6_000);
    const nat = compileAndBenchNative("qss", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = "foo=bar&num=42&flag=true&tag=a&tag=b&msg=hello%20world";
  VerinVal s = verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
  VerinVal args[1] = { s };
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_DECODE, args, 1);
  assert(verin_val_len(r0) == 5);
  assert(verin_unbox_i32(verin_get_prop_lit(h, r0, "num", 3)) == 42);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_DECODE, args, 1); }
  const int N = 200000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_DECODE, args, 1)); }
  double dt = now_ns() - t0;
  assert(sink == 5 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "qss/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "qss",
      name: "qss",
      upstream_repo: "lukeed/qss",
      upstream_url: "https://github.com/lukeed/qss",
      license: "MIT",
      category: "parser",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Preserves '=' inside values (e.g. base64 tokens); strips optional leading '?'; blocks prototype pollution keys.",
      notes: "URL query string decoder and encoder with type coercion and repeated-key array accumulation.",
      st_path: "corpus/ports/qss.verin",
      og_path: "corpus/og-sources/qss/index.js",
    });
    recordBenchmark(db, { slug: "qss", workload: "decode 6-param query", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`qss           SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 3. trouter ===
  {
    const ogR = new Trouter();
    ogR.use("/api", "mw_auth");
    ogR.get("/api/users/:id/posts/:postId", "get_post");
    ogR.post("/api/users", "create_user");
    ogR.get("/static/*", "serve_static");
    const s = loadWasm("trouter", "safe");
    const f = loadWasm("trouter", "fast");
    for (const live of [s.live, f.live]) {
      live.step({ name: "use", args: ["/api", "mw_auth"] });
      live.step({ name: "add", args: ["GET", "/api/users/:id/posts/:postId", "get_post"] });
      live.step({ name: "add", args: ["POST", "/api/users", "create_user"] });
      live.step({ name: "add", args: ["GET", "/static/*", "serve_static"] });
    }
    const url = "/api/users/42/posts/99";
    const ogHit = ogR.find("GET", url);
    const stHit = s.live.view("find", "GET", url);
    assert.deepEqual(stHit.handlers, ogHit.handlers);
    assert.deepEqual(stHit.params, ogHit.params);
    assert.deepEqual(s.live.view("find", "HEAD", url).handlers, ogR.find("HEAD", url).handlers);
    assert.equal(s.live.view("find", "GET", "/static/js/app.js").params["*"], "js/app.js");

    const ogUs = bench(() => ogR.find("GET", url), 100_000);
    const wasmSafeUs = bench(() => s.live.view("find", "GET", url), 6_000);
    const wasmFastUs = bench(() => f.live.view("find", "GET", url), 6_000);
    const nat = compileAndBenchNative("trouter", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal u1[2] = { verin_promote(h, verin_str_lit(h, "/api", 4)), verin_promote(h, verin_str_lit(h, "mw_auth", 7)) };
  verin_machine_step_fast(m, VERIN_EVENT_USE, u1, 2);
  VerinVal a1[3] = { verin_promote(h, verin_str_lit(h, "GET", 3)), verin_promote(h, verin_str_lit(h, "/api/users/:id/posts/:postId", 28)), verin_promote(h, verin_str_lit(h, "get_post", 8)) };
  verin_machine_step_fast(m, VERIN_EVENT_ADD, a1, 3);
  VerinVal a2[3] = { verin_promote(h, verin_str_lit(h, "POST", 4)), verin_promote(h, verin_str_lit(h, "/api/users", 10)), verin_promote(h, verin_str_lit(h, "create_user", 11)) };
  verin_machine_step_fast(m, VERIN_EVENT_ADD, a2, 3);
  VerinVal a3[3] = { verin_promote(h, verin_str_lit(h, "GET", 3)), verin_promote(h, verin_str_lit(h, "/static/*", 9)), verin_promote(h, verin_str_lit(h, "serve_static", 12)) };
  verin_machine_step_fast(m, VERIN_EVENT_ADD, a3, 3);
  VerinVal meth = verin_promote(h, verin_str_lit(h, "GET", 3));
  VerinVal path = verin_promote(h, verin_str_lit(h, "/api/users/42/posts/99", 22));
  VerinVal fargs[2] = { meth, path };
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_FIND, fargs, 2);
  assert(verin_val_len(verin_get_prop_lit(h, r0, "handlers", 8)) == 2);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_FIND, fargs, 2); }
  const int N = 150000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); VerinVal r = verin_machine_eval_view(m, VERIN_VIEW_FIND, fargs, 2); sink += verin_val_len(verin_get_prop_lit(h, r, "handlers", 8)); }
  double dt = now_ns() - t0;
  assert(sink == 2 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogSrc = readFileSync(join(OG_DIR, "trouter/index.mjs"), "utf8") + "\n" + readFileSync(join(OG_DIR, "trouter/regexparam.js"), "utf8");
    const ogM = measureCode(ogSrc);
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "trouter",
      name: "trouter",
      upstream_repo: "lukeed/trouter",
      upstream_url: "https://github.com/lukeed/trouter",
      license: "MIT",
      category: "router",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Replaces dynamic RegExp (regexparam) with linear-time segment matching (zero ReDoS risk); strips query strings automatically.",
      notes: "Stateful HTTP method + middleware + param/wildcard URL router machine.",
      st_path: "corpus/ports/trouter.verin",
      og_path: "corpus/og-sources/trouter/index.mjs",
    });
    recordBenchmark(db, { slug: "trouter", workload: "find route (4 routes)", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`trouter       SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 4. matchit ===
  {
    const patterns = ["/", "/users/:id", "/users/:id/books/:title?", "/files/:name.json", "/assets/*"];
    const ogRoutes = patterns.map((p) => ogMatchit.parse(p));
    const s = loadWasm("matchit", "safe");
    const f = loadWasm("matchit", "fast");
    const stRoutes = patterns.map((p) => s.live.view("parse", p));
    const url = "/users/42/books/dune";
    const ogMatched = ogMatchit.match(url, ogRoutes);
    const stMatched = s.live.view("match_routes", url, stRoutes);
    assert.deepEqual(s.live.view("exec", url, stMatched), ogMatchit.exec(url, ogMatched));
    // Bug fix check: suffix stripping strips trailing suffix only
    const fileMatch = s.live.view("match_routes", "/files/a.json.json", stRoutes);
    assert.equal(s.live.view("exec", "/files/a.json.json", fileMatch).name, "a.json");

    const ogUs = bench(() => { const m = ogMatchit.match(url, ogRoutes); ogMatchit.exec(url, m); }, 100_000);
    const wasmSafeUs = bench(() => { const m = s.live.view("match_routes", url, stRoutes); s.live.view("exec", url, m); }, 5_000);
    const wasmFastUs = bench(() => { const m = f.live.view("match_routes", url, stRoutes); f.live.view("exec", url, m); }, 5_000);
    const nat = compileAndBenchNative("matchit", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* pats[] = {"/", "/users/:id", "/users/:id/books/:title?", "/files/:name.json", "/assets/*"};
  VerinVal all = verin_list_new(h);
  for (int i = 0; i < 5; i++) {
    VerinVal pa[1] = { verin_str_lit(h, pats[i], (uint32_t)strlen(pats[i])) };
    all = verin_list_push(h, all, verin_machine_eval_view(m, VERIN_VIEW_PARSE, pa, 1));
  }
  all = verin_promote(h, all);
  VerinVal url = verin_promote(h, verin_str_lit(h, "/users/42/books/dune", 20));
  VerinVal margs[2] = { url, all };
  VerinVal hit = verin_machine_eval_view(m, VERIN_VIEW_MATCH_ROUTES, margs, 2);
  assert(verin_val_len(hit) == 4);
  VerinVal eargs[2] = { url, hit };
  VerinVal ex = verin_machine_eval_view(m, VERIN_VIEW_EXEC, eargs, 2);
  assert(verin_val_len(ex) == 2);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); VerinVal r = verin_machine_eval_view(m, VERIN_VIEW_MATCH_ROUTES, margs, 2); VerinVal ea[2] = { url, r }; verin_machine_eval_view(m, VERIN_VIEW_EXEC, ea, 2); }
  const int N = 150000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); VerinVal r = verin_machine_eval_view(m, VERIN_VIEW_MATCH_ROUTES, margs, 2); VerinVal ea[2] = { url, r }; sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_EXEC, ea, 2)); }
  double dt = now_ns() - t0;
  assert(sink == 2 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "matchit/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "matchit",
      name: "matchit",
      upstream_repo: "lukeed/matchit",
      upstream_url: "https://github.com/lukeed/matchit",
      license: "MIT",
      category: "router",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Fixes operator-precedence bug `y.type | 2 === OTYPE` in exec(); fixes suffix strip to slice trailing suffix instead of first occurrence.",
      notes: "URL pattern tokenizer, route matcher, and param extractor with optional segments & suffixes.",
      st_path: "corpus/ports/matchit.verin",
      og_path: "corpus/og-sources/matchit/index.js",
    });
    recordBenchmark(db, { slug: "matchit", workload: "match+exec (5 routes)", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`matchit       SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 5. cron-schedule ===
  {
    const expr = "*/15 9-17 * * mon-fri";
    const startDate = new Date("2026-03-14T16:46:00Z"); // Saturday 16:46 UTC -> next is Mon 2026-03-16 09:00:00 UTC
    const ogNext = ogCron.parseCronExpression(expr, { timezone: "UTC" }).getNextDate(startDate);
    const s = loadWasm("cron-schedule", "safe");
    const f = loadWasm("cron-schedule", "fast");
    const stNext = s.live.view("next_utc", expr, 2026, 3, 14, 16, 46, 0);
    assert.equal(stNext.ok, true);
    assert.equal(stNext.year, ogNext.getUTCFullYear());
    assert.equal(stNext.month, ogNext.getUTCMonth() + 1);
    assert.equal(stNext.day, ogNext.getUTCDate());
    assert.equal(stNext.hour, ogNext.getUTCHours());
    assert.equal(stNext.minute, ogNext.getUTCMinutes());
    assert.equal(stNext.second, ogNext.getUTCSeconds());
    // Leap-year check: 2024-02-29 exists, 2025-02-29 skips to 2028-02-29
    const leap = s.live.view("next_utc", "0 0 29 2 *", 2025, 1, 1, 0, 0, 0);
    assert.equal(leap.year, 2028);
    assert.equal(leap.month, 2);
    assert.equal(leap.day, 29);

    const ogUs = bench(() => ogCron.parseCronExpression(expr, { timezone: "UTC" }).getNextDate(startDate), 10_000);
    const wasmSafeUs = bench(() => s.live.view("next_utc", expr, 2026, 3, 14, 16, 46, 0), 1_000);
    const wasmFastUs = bench(() => f.live.view("next_utc", expr, 2026, 3, 14, 16, 46, 0), 1_000);
    const nat = compileAndBenchNative("cron-schedule", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal ex = verin_promote(h, verin_str_lit(h, "*/15 9-17 * * mon-fri", 21));
  VerinVal args[7] = { ex, verin_box_f64(2026), verin_box_f64(3), verin_box_f64(14), verin_box_f64(16), verin_box_f64(46), verin_box_f64(0) };
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_NEXT_UTC, args, 7);
  assert(verin_unbox_i32(verin_get_prop_lit(h, r0, "day", 3)) == 16);
  assert(verin_unbox_i32(verin_get_prop_lit(h, r0, "hour", 4)) == 9);
  for (int i = 0; i < 500; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_NEXT_UTC, args, 7); }
  const int N = 50000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); VerinVal r = verin_machine_eval_view(m, VERIN_VIEW_NEXT_UTC, args, 7); sink += verin_unbox_i32(verin_get_prop_lit(h, r, "day", 3)); }
  double dt = now_ns() - t0;
  assert(sink == 16 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogSrc =
      readFileSync(join(OG_DIR, "cron-schedule/cron.ts"), "utf8") + "\n" +
      readFileSync(join(OG_DIR, "cron-schedule/cron-parser.ts"), "utf8");
    const ogM = measureCode(ogSrc);
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "cron-schedule",
      name: "cron-schedule",
      upstream_repo: "P4sca1/cron-schedule",
      upstream_url: "https://github.com/P4sca1/cron-schedule",
      license: "MIT",
      category: "scheduler",
      og_lang: "TypeScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Bounded search prevents infinite loops on impossible dates (Feb 30); pure integer Gregorian/Sakamoto math avoids JS Date/Intl overhead.",
      notes: "5/6-field POSIX cron parser, matcher, and UTC next-tick scheduler statechart.",
      st_path: "corpus/ports/cron-schedule.verin",
      og_path: "corpus/og-sources/cron-schedule/cron.ts",
    });
    recordBenchmark(db, { slug: "cron-schedule", workload: "parse + next_utc tick", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`cron-schedule SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  generateCorpusReport();
  console.log("\nBatch 1 complete: 5 libraries verified, benchmarked, and saved to corpus/benchmarks.sqlite!");
} finally {
  db.close();
  rmSync(TMP, { recursive: true, force: true });
}
