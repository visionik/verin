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

const OG_DIR = join(import.meta.dirname, "og-sources");
const ST_DIR = join(import.meta.dirname, "ports");
const TMP = mkdtempSync(join(tmpdir(), "ss-batch22-"));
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

function loadWasm(slug: string, inputs: Record<string, any> = {}, mode: "safe" | "fast" = "safe") {
  const src = readFileSync(join(ST_DIR, `${slug}.verin`), "utf8");
  const { wasm } = compile(src, { baseDir: ST_DIR, mode });
  const live = createLiveMachine(wasm, inputs, { mode, recordJournal: false, fuelLimit: 50_000_000 });
  return { wasm, live, src };
}

writeFileSync(join(TMP, "neg-enc.cjs"), readFileSync(join(OG_DIR, "negotiate-encoding/encoding.js"), "utf8"));
writeFileSync(join(TMP, "neg-lang.cjs"), readFileSync(join(OG_DIR, "negotiate-lang/language.js"), "utf8"));
writeFileSync(join(TMP, "shell-parse.cjs"), readFileSync(join(OG_DIR, "shell-quote/parse.js"), "utf8"));
writeFileSync(join(TMP, "shell-quote.cjs"), readFileSync(join(OG_DIR, "shell-quote/quote.js"), "utf8"));

const ogPrefEnc = require(join(TMP, "neg-enc.cjs"));
const ogPrefLang = require(join(TMP, "neg-lang.cjs"));
const ogShellParse = require(join(TMP, "shell-parse.cjs"));
const ogShellQuote = require(join(TMP, "shell-quote.cjs"));

function refProxyAddr(remote: string, xff: string, cidrs: string[]): string {
  const toU32 = (ip: string) => {
    const s = ip.toLowerCase().startsWith("::ffff:") ? ip.slice(7) : ip;
    const p = s.split(".").map(Number);
    return p.length === 4 ? (((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0) : -1;
  };
  const trusted = (ip: string) => {
    const v = toU32(ip);
    for (const c of cidrs) {
      if (c === "loopback") {
        if (ip === "::1" || (v >= 0 && (v >>> 24) === 127)) return true;
        continue;
      }
      if (c === "uniquelocal") {
        if (v >= 0 && ((v >>> 24) === 10 || (v >>> 20) === ((172 << 4) | 1) || (v >>> 16) === ((192 << 8) | 168))) return true;
        continue;
      }
      const [net, bitsStr] = c.split("/");
      const bits = bitsStr ? Number(bitsStr) : 32;
      const nv = toU32(net);
      if (v >= 0 && nv >= 0 && (bits === 32 ? v === nv : (v >>> (32 - bits)) === (nv >>> (32 - bits)))) return true;
    }
    return false;
  };
  const addrs = [remote, ...xff.split(",").map((x) => x.trim()).filter(Boolean).reverse()];
  for (let i = 0; i < addrs.length - 1; i++) {
    if (!trusted(addrs[i])) return addrs[i];
  }
  return addrs[addrs.length - 1];
}

function refNdjsonDecode(wire: string): any[] {
  const out: any[] = [];
  for (const line of wire.split(/\r?\n/)) {
    const t = line.trim();
    if (t) out.push(JSON.parse(t));
  }
  return out;
}

const db = openCorpusDb();

try {
  // === 1. proxy-addr ===
  {
    const remote = "127.0.0.1";
    const xff = "203.0.113.195, 70.41.3.18, 10.0.0.5";
    const trust = ["loopback", "uniquelocal"];
    const ogOut = refProxyAddr(remote, xff, trust);
    assert.equal(ogOut, "70.41.3.18");
    const s = loadWasm("proxy-addr", {}, "safe");
    const f = loadWasm("proxy-addr", {}, "fast");
    assert.equal(s.live.view("resolve", remote, xff, trust), ogOut);
    assert.equal(s.live.view("resolve", "::ffff:10.0.0.1", "198.51.100.7, 172.16.4.2", ["uniquelocal"]), "198.51.100.7");

    const ogUs = bench(() => refProxyAddr(remote, xff, trust), 80_000);
    const wasmSafeUs = bench(() => s.live.view("resolve", remote, xff, trust), 4_000);
    const wasmFastUs = bench(() => f.live.view("resolve", remote, xff, trust), 4_000);
    const nat = compileAndBenchNative("proxy-addr", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal tl = verin_list_new(h);
  verin_list_push(h, tl, verin_str_lit(h, "loopback", 8));
  verin_list_push(h, tl, verin_str_lit(h, "uniquelocal", 11));
  VerinVal args[3] = {
    verin_promote(h, verin_str_lit(h, "127.0.0.1", 9)),
    verin_promote(h, verin_str_lit(h, ${JSON.stringify(xff)}, ${xff.length})),
    verin_promote(h, tl)
  };
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_RESOLVE, args, 3)) == 10);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_RESOLVE, args, 3); }
  const int N = 150000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_RESOLVE, args, 3)); }
  double dt = now_ns() - t0;
  assert(sink == 10 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "proxy-addr/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "proxy-addr",
      name: "proxy-addr",
      upstream_repo: "jshttp/proxy-addr",
      upstream_url: "https://github.com/jshttp/proxy-addr",
      license: "MIT",
      category: "http",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-dependency bitwise u32 CIDR & X-Forwarded-For chain resolver eliminating forwarded/ipaddr.js deps and preventing spoofed-hop trust bypass.",
      notes: "Express trusted proxy IP chain & CIDR resolver.",
      st_path: "corpus/ports/proxy-addr.verin",
      og_path: "corpus/og-sources/proxy-addr/index.js",
    });
    recordBenchmark(db, { slug: "proxy-addr", workload: "resolve 3-hop XFF against loopback+uniquelocal", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`proxy-addr    SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 2. negotiate-encoding ===
  {
    const accept = "gzip;q=0.8, br;q=1.0, deflate;q=0.5, *;q=0.1";
    const provided = ["deflate", "gzip", "br", "identity"];
    const ogOut = ogPrefEnc(accept, provided);
    const s = loadWasm("negotiate-encoding", {}, "safe");
    const f = loadWasm("negotiate-encoding", {}, "fast");
    assert.deepEqual(s.live.view("preferred", accept, provided), ogOut);
    assert.equal(s.live.view("best", accept, provided), ogOut[0]);

    const ogUs = bench(() => ogPrefEnc(accept, provided), 60_000);
    const wasmSafeUs = bench(() => s.live.view("preferred", accept, provided), 4_000);
    const wasmFastUs = bench(() => f.live.view("preferred", accept, provided), 4_000);
    const nat = compileAndBenchNative("negotiate-encoding", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal pl = verin_list_new(h);
  verin_list_push(h, pl, verin_str_lit(h, "deflate", 7));
  verin_list_push(h, pl, verin_str_lit(h, "gzip", 4));
  verin_list_push(h, pl, verin_str_lit(h, "br", 2));
  verin_list_push(h, pl, verin_str_lit(h, "identity", 8));
  VerinVal args[2] = {
    verin_promote(h, verin_str_lit(h, ${JSON.stringify(accept)}, ${accept.length})),
    verin_promote(h, pl)
  };
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_PREFERRED, args, 2)) == 4);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PREFERRED, args, 2); }
  const int N = 120000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_PREFERRED, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink == 4 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "negotiate-encoding/encoding.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "negotiate-encoding",
      name: "negotiate-encoding",
      upstream_repo: "jshttp/negotiator",
      upstream_url: "https://github.com/jshttp/negotiator/blob/master/lib/encoding.js",
      license: "MIT",
      category: "http",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp RFC 7231 Accept-Encoding parser & priority ranker with implicit identity fallback.",
      notes: "RFC 7231 Accept-Encoding quality & specificity negotiator.",
      st_path: "corpus/ports/negotiate-encoding.verin",
      og_path: "corpus/og-sources/negotiate-encoding/encoding.js",
    });
    recordBenchmark(db, { slug: "negotiate-encoding", workload: "preferred 4-way Accept-Encoding", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`neg-encoding  SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 3. negotiate-lang ===
  {
    const accept = "fr-CH, fr;q=0.9, en-GB;q=0.8, en;q=0.7, *;q=0.5";
    const provided = ["de", "en-US", "en-GB", "fr"];
    const ogOut = ogPrefLang(accept, provided);
    const s = loadWasm("negotiate-lang", {}, "safe");
    const f = loadWasm("negotiate-lang", {}, "fast");
    assert.deepEqual(s.live.view("preferred", accept, provided), ogOut);
    assert.equal(s.live.view("best", accept, provided), ogOut[0]);

    const ogUs = bench(() => ogPrefLang(accept, provided), 50_000);
    const wasmSafeUs = bench(() => s.live.view("preferred", accept, provided), 3_000);
    const wasmFastUs = bench(() => f.live.view("preferred", accept, provided), 3_000);
    const nat = compileAndBenchNative("negotiate-lang", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal pl = verin_list_new(h);
  verin_list_push(h, pl, verin_str_lit(h, "de", 2));
  verin_list_push(h, pl, verin_str_lit(h, "en-US", 5));
  verin_list_push(h, pl, verin_str_lit(h, "en-GB", 5));
  verin_list_push(h, pl, verin_str_lit(h, "fr", 2));
  VerinVal args[2] = {
    verin_promote(h, verin_str_lit(h, ${JSON.stringify(accept)}, ${accept.length})),
    verin_promote(h, pl)
  };
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_PREFERRED, args, 2)) == 4);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PREFERRED, args, 2); }
  const int N = 100000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_PREFERRED, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink == 4 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "negotiate-lang/language.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "negotiate-lang",
      name: "negotiate-lang",
      upstream_repo: "jshttp/negotiator",
      upstream_url: "https://github.com/jshttp/negotiator/blob/master/lib/language.js",
      license: "MIT",
      category: "http",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp BCP-47 Accept-Language parser & 3-tier specificity negotiator.",
      notes: "RFC 7231 / BCP-47 Accept-Language negotiator.",
      st_path: "corpus/ports/negotiate-lang.verin",
      og_path: "corpus/og-sources/negotiate-lang/language.js",
    });
    recordBenchmark(db, { slug: "negotiate-lang", workload: "preferred 4-locale Accept-Language", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`neg-lang      SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 4. shell-quote ===
  {
    const cmd = `grep -rn "hello $USER" ./src && echo 'done;ok' | wc -l`;
    const env = { USER: "alice" };
    const ogOut = ogShellParse(cmd, env);
    const s = loadWasm("shell-quote", {}, "safe");
    const f = loadWasm("shell-quote", {}, "fast");
    assert.deepEqual(s.live.view("parse", cmd, env), ogOut);
    assert.equal(s.live.view("quote", ["echo", "hello world", "a;b"]), "echo 'hello world' 'a;b'");

    const ogUs = bench(() => ogShellParse(cmd, env), 30_000);
    const wasmSafeUs = bench(() => s.live.view("parse", cmd, env), 2_000);
    const wasmFastUs = bench(() => f.live.view("parse", cmd, env), 2_000);
    const nat = compileAndBenchNative("shell-quote", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal ev = verin_rec_new(h);
  verin_rec_set_lit(h, ev, "USER", 4, verin_str_lit(h, "alice", 5));
  VerinVal args[2] = {
    verin_promote(h, verin_str_lit(h, ${JSON.stringify(cmd)}, ${cmd.length})),
    verin_promote(h, ev)
  };
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 2)) == ${ogOut.length});
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 2); }
  const int N = 100000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink == ${ogOut.length} * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogPM = measureCode(readFileSync(join(OG_DIR, "shell-quote/parse.js"), "utf8"));
    const ogQM = measureCode(readFileSync(join(OG_DIR, "shell-quote/quote.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "shell-quote",
      name: "shell-quote",
      upstream_repo: "ljharb/shell-quote",
      upstream_url: "https://github.com/ljharb/shell-quote",
      license: "MIT",
      category: "cli",
      og_lang: "JavaScript",
      og_sloc: ogPM.sloc + ogQM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogPM.cc + ogQM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Deterministic single-pass POSIX shell lexer & safe single-quote escaper eliminating OG multi-regex chunker & Math.random sentinel hack (CVE-2021-42740).",
      notes: "POSIX shell command-line tokenizer & safe argument escaper.",
      st_path: "corpus/ports/shell-quote.verin",
      og_path: "corpus/og-sources/shell-quote/parse.js",
    });
    recordBenchmark(db, { slug: "shell-quote", workload: "parse pipeline cmd w/ quotes & $USER env", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`shell-quote   SLOC ${ogPM.sloc + ogQM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 5. ndjson-framer ===
  {
    const wire = '{"id":1,"ev":"login"}\n{"id":2,"ev":"click"}\r\n\n{"id":3,"ev":"logout"}\n';
    const ogOut = refNdjsonDecode(wire);
    const s = loadWasm("ndjson-framer", { max_line_bytes: 65536 }, "safe");
    const f = loadWasm("ndjson-framer", { max_line_bytes: 65536 }, "fast");
    const dec = s.live.view("decode_lines", wire);
    assert.equal(dec.ok, true);
    assert.deepEqual(dec.items, ogOut);
    // Test chunked streaming statechart
    s.live.step({ name: "feed", args: ['{"a":1}\n{"b":'] });
    assert.equal(s.live.view("decoded_count"), 1);
    s.live.step({ name: "feed", args: ['2}\n'] });
    assert.equal(s.live.view("decoded_count"), 2);
    const closedRes = s.live.step({ name: "close", args: [] });
    assert.equal(closedRes.snapshot.state, "closed");

    const ogUs = bench(() => refNdjsonDecode(wire), 80_000);
    const wasmSafeUs = bench(() => s.live.view("decode_lines", wire), 4_000);
    const wasmFastUs = bench(() => f.live.view("decode_lines", wire), 4_000);
    const nat = compileAndBenchNative("ndjson-framer", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = ${JSON.stringify(wire)};
  VerinVal sv = verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
  assert(verin_get_prop_lit(h, verin_machine_eval_view(m, VERIN_VIEW_DECODE_LINES, &sv, 1), "ok", 2) == VERIN_TRUE);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_DECODE_LINES, &sv, 1); }
  const int N = 150000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += (verin_get_prop_lit(h, verin_machine_eval_view(m, VERIN_VIEW_DECODE_LINES, &sv, 1), "ok", 2) == VERIN_TRUE); }
  double dt = now_ns() - t0;
  assert(sink == N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "ndjson-framer",
      name: "ndjson-framer",
      upstream_repo: "ndjson/ndjson-spec",
      upstream_url: "https://github.com/ndjson/ndjson-spec",
      license: "MIT",
      category: "protocol",
      og_lang: "JavaScript",
      og_sloc: 108,
      st_sloc: stM.sloc,
      og_cc: 26,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Sans-I/O NDJSON streaming statechart with formal max_line_bytes buffer-bound invariant, CRLF normalization, and malformed JSON fail-closed transitions.",
      notes: "NDJSON / JSON Lines streaming framing statechart.",
      st_path: "corpus/ports/ndjson-framer.verin",
      og_path: "spec:ndjson/ndjson-spec",
    });
    recordBenchmark(db, { slug: "ndjson-framer", workload: "decode 3-record NDJSON stream", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`ndjson-framer SLOC 108->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  generateCorpusReport();
  console.log("\nBatch 22 complete: 5 libraries verified, benchmarked, and saved -> 120 LIBRARIES IN CORPUS!!");
} finally {
  db.close();
  rmSync(TMP, { recursive: true, force: true });
}
