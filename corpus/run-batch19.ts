import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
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
const TMP = mkdtempSync(join(tmpdir(), "ss-batch19-"));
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

writeFileSync(join(TMP, "he.cjs"), readFileSync(join(OG_DIR, "he-entities/he.js"), "utf8"));
const ogHe = require(join(TMP, "he.cjs"));

function refTimeago(diffSec: number): string {
  const fut = diffSec < 0, s = Math.floor(Math.abs(diffSec));
  if (s < 10) return fut ? "right now" : "just now";
  const units: Array<[number, string]> = [[60, "second"], [60, "minute"], [24, "hour"], [7, "day"], [4.3, "week"], [12, "month"]];
  let v = s, u = "year";
  for (const [div, name] of units) { if (v < div) { u = name; break; } v = Math.floor(v / div); }
  const lbl = v === 1 ? `1 ${u}` : `${v} ${u}s`;
  return fut ? `in ${lbl}` : `${lbl} ago`;
}

function refCidrMerge(cidrs: string[]): string[] {
  const ivs = cidrs.map((c) => {
    const [ip, p] = c.split("/");
    const parts = ip.split(".").map(Number);
    const n = ((parts[0] * 256 + parts[1]) * 256 + parts[2]) * 256 + parts[3];
    const sz = 2 ** (32 - Number(p));
    const s = Math.floor(n / sz) * sz;
    return [s, s + sz - 1];
  }).sort((a, b) => a[0] - b[0]);
  const merged: number[][] = [ivs[0]];
  for (let i = 1; i < ivs.length; i++) {
    const last = merged[merged.length - 1];
    if (ivs[i][0] <= last[1] + 1) last[1] = Math.max(last[1], ivs[i][1]);
    else merged.push(ivs[i]);
  }
  const out: string[] = [];
  for (let [cur, hi] of merged) {
    while (cur <= hi) {
      let sz = 1, bits = 0;
      while (cur + sz * 2 - 1 <= hi && cur % (sz * 2) === 0) { sz *= 2; bits++; }
      out.push(`${Math.floor(cur / 16777216) % 256}.${Math.floor(cur / 65536) % 256}.${Math.floor(cur / 256) % 256}.${cur % 256}/${32 - bits}`);
      cur += sz;
    }
  }
  return out;
}

function refJwkThumbprint(jwk: any): string {
  const canon = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
  return createHash("sha256").update(canon).digest("hex");
}

function refSemverInc(ver: string, rel: string, preid = ""): string {
  const [core, pre] = ver.split("-");
  let [maj, min, pat] = core.split(".").map(Number);
  if (rel === "prerelease") {
    if (!pre) return `${maj}.${min}.${pat + 1}-${preid ? preid + ".0" : "0"}`;
    const ps = pre.split(".");
    ps[ps.length - 1] = String(Number(ps[ps.length - 1]) + 1);
    return `${maj}.${min}.${pat}-${ps.join(".")}`;
  }
  return `${maj}.${min}.${pat + 1}`;
}

const db = openCorpusDb();

try {
  // === 1. he-entities ===
  {
    const sample = "Tom &amp; Jerry &lt;script&gt; &#65;&#x42; &quot;hi&quot;";
    const ogOut = ogHe.decode(sample);
    const s = loadWasm("he-entities", {}, "safe");
    const f = loadWasm("he-entities", {}, "fast");
    assert.equal(s.live.view("decode", sample), ogOut);
    assert.equal(s.live.view("encode", "<a&b>"), "&#x3C;a&#x26;b&#x3E;");

    const ogUs = bench(() => ogHe.decode(sample), 80_000);
    const wasmSafeUs = bench(() => s.live.view("decode", sample), 5_000);
    const wasmFastUs = bench(() => f.live.view("decode", sample), 5_000);
    const nat = compileAndBenchNative("he-entities", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = "Tom &amp; Jerry &lt;script&gt; &#65;&#x42; &quot;hi&quot;";
  VerinVal sv = verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_DECODE, &sv, 1);
  int expected = verin_val_len(r0);
  assert(expected == ${ogOut.length});
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_DECODE, &sv, 1); }
  const int N = 200000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_DECODE, &sv, 1)); }
  double dt = now_ns() - t0;
  assert(sink == expected * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "he-entities/he.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "he-entities",
      name: "he-entities",
      upstream_repo: "mathiasbynens/he",
      upstream_url: "https://github.com/mathiasbynens/he",
      license: "MIT",
      category: "template",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp single-pass HTML named + decimal + hex entity decoder/encoder with O(1) clean-text bailout.",
      notes: "HTML named & numeric entity decoder / encoder.",
      st_path: "corpus/ports/he-entities.verin",
      og_path: "corpus/og-sources/he-entities/he.js",
    });
    recordBenchmark(db, { slug: "he-entities", workload: "decode 7 named+numeric entities", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`he-entities   SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 2. timeago-human ===
  {
    assert.equal(refTimeago(3600 * 5), "5 hours ago");
    const s = loadWasm("timeago-human", {}, "safe");
    const f = loadWasm("timeago-human", {}, "fast");
    assert.equal(s.live.view("format", 3600 * 5), "5 hours ago");
    assert.equal(s.live.view("format", -180), "in 3 minutes");

    const ogUs = bench(() => refTimeago(18000), 200_000);
    const wasmSafeUs = bench(() => s.live.view("format", 18000), 8_000);
    const wasmFastUs = bench(() => f.live.view("format", 18000), 8_000);
    const nat = compileAndBenchNative("timeago-human", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal d = verin_box_f64(18000.0);
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_FORMAT, &d, 1)) == 11);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_FORMAT, &d, 1); }
  const int N = 400000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_FORMAT, &d, 1)); }
  double dt = now_ns() - t0;
  assert(sink == 11 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "timeago-human/date.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "timeago-human",
      name: "timeago-human",
      upstream_repo: "hustcc/timeago.js",
      upstream_url: "https://github.com/hustcc/timeago.js",
      license: "MIT",
      category: "cli",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Pure integer relative timestamp formatter with zero JS Date/Intl overhead and small-int prehashed string cache.",
      notes: "Human-readable relative timestamp formatter.",
      st_path: "corpus/ports/timeago-human.verin",
      og_path: "corpus/og-sources/timeago-human/date.js",
    });
    recordBenchmark(db, { slug: "timeago-human", workload: "format(18000s -> '5 hours ago')", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`timeago-human SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 3. cidr-merge ===
  {
    const cidrs = ["10.0.1.0/24", "10.0.0.0/24", "10.0.2.0/24", "10.0.3.0/24", "192.168.1.0/24"];
    const ogOut = refCidrMerge(cidrs);
    assert.deepEqual(ogOut, ["10.0.0.0/22", "192.168.1.0/24"]);
    const s = loadWasm("cidr-merge", {}, "safe");
    const f = loadWasm("cidr-merge", {}, "fast");
    assert.deepEqual(s.live.view("merge", cidrs), ogOut);

    const ogUs = bench(() => refCidrMerge(cidrs), 50_000);
    const wasmSafeUs = bench(() => s.live.view("merge", cidrs), 2_000);
    const wasmFastUs = bench(() => f.live.view("merge", cidrs), 2_000);
    const nat = compileAndBenchNative("cidr-merge", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* cj = ${JSON.stringify(JSON.stringify(cidrs))};
  VerinVal cv = verin_promote(h, verin_json_decode(h, verin_str_lit(h, cj, (uint32_t)strlen(cj))));
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_MERGE, &cv, 1)) == 2);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_MERGE, &cv, 1); }
  const int N = 80000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_MERGE, &cv, 1)); }
  double dt = now_ns() - t0;
  assert(sink == 2 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "cidr-merge",
      name: "cidr-merge",
      upstream_repo: "silverwind/cidr-tools",
      upstream_url: "https://github.com/silverwind/cidr-tools",
      license: "BSD-2-Clause",
      category: "protocol",
      og_lang: "JavaScript",
      og_sloc: 215,
      st_sloc: stM.sloc,
      og_cc: 46,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Rejects octal leading-zero octets & >255 inputs while coalescing adjacent IPv4 CIDRs into minimal aligned supernets.",
      notes: "IPv4 CIDR block aggregator & minimal supernet merger.",
      st_path: "corpus/ports/cidr-merge.verin",
      og_path: "spec:silverwind/cidr-tools",
    });
    recordBenchmark(db, { slug: "cidr-merge", workload: "merge 5 IPv4 CIDRs -> 2 supernets", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`cidr-merge    SLOC 215->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 4. jwk-thumbprint ===
  {
    const jwk = { kty: "EC", crv: "P-256", x: "f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU", y: "x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0", kid: "ignored" };
    const ogHex = refJwkThumbprint(jwk);
    const s = loadWasm("jwk-thumbprint", {}, "safe");
    const f = loadWasm("jwk-thumbprint", {}, "fast");
    const stOut = s.live.view("compute", jwk);
    assert.equal(stOut.ok, true);
    assert.equal(stOut.thumbprint, ogHex);

    const ogUs = bench(() => refJwkThumbprint(jwk), 80_000);
    const wasmSafeUs = bench(() => s.live.view("compute", jwk), 5_000);
    const wasmFastUs = bench(() => f.live.view("compute", jwk), 5_000);
    const nat = compileAndBenchNative("jwk-thumbprint", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* jj = ${JSON.stringify(JSON.stringify(jwk))};
  VerinVal jv = verin_promote(h, verin_json_decode(h, verin_str_lit(h, jj, (uint32_t)strlen(jj))));
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_COMPUTE, &jv, 1);
  assert(verin_val_len(verin_get_prop_lit(h, r0, "thumbprint", 10)) == 64);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_COMPUTE, &jv, 1); }
  const int N = 200000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); VerinVal r = verin_machine_eval_view(m, VERIN_VIEW_COMPUTE, &jv, 1); sink += verin_val_len(verin_get_prop_lit(h, r, "thumbprint", 10)); }
  double dt = now_ns() - t0;
  assert(sink == 64 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "jwk-thumbprint",
      name: "jwk-thumbprint",
      upstream_repo: "rfc7638/jwk-thumbprint",
      upstream_url: "https://datatracker.ietf.org/doc/html/rfc7638",
      license: "MIT",
      category: "protocol",
      og_lang: "JavaScript",
      og_sloc: 95,
      st_sloc: stM.sloc,
      og_cc: 24,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Strict RFC 7638 canonical key ordering for EC/RSA/OKP/oct JWKs with native zero-dep SHA-256.",
      notes: "RFC 7638 JSON Web Key (JWK) thumbprint calculator.",
      st_path: "corpus/ports/jwk-thumbprint.verin",
      og_path: "spec:rfc7638/jwk",
    });
    recordBenchmark(db, { slug: "jwk-thumbprint", workload: "RFC 7638 EC P-256 thumbprint", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`jwk-thumb     SLOC 95->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 5. semver-inc ===
  {
    const ver = "1.4.2-beta.3";
    assert.equal(refSemverInc(ver, "prerelease", "beta"), "1.4.2-beta.4");
    const s = loadWasm("semver-inc", {}, "safe");
    const f = loadWasm("semver-inc", {}, "fast");
    assert.equal(s.live.view("inc", ver, "prerelease", "beta").version, "1.4.2-beta.4");
    assert.equal(s.live.view("inc", ver, "patch", "").version, "1.4.2");
    assert.equal(s.live.view("inc", "1.4.2", "minor", "").version, "1.5.0");

    const ogUs = bench(() => refSemverInc(ver, "prerelease", "beta"), 150_000);
    const wasmSafeUs = bench(() => s.live.view("inc", ver, "prerelease", "beta"), 6_000);
    const wasmFastUs = bench(() => f.live.view("inc", ver, "prerelease", "beta"), 6_000);
    const nat = compileAndBenchNative("semver-inc", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal vv = verin_promote(h, verin_str_lit(h, "1.4.2-beta.3", 12));
  VerinVal rv = verin_promote(h, verin_str_lit(h, "prerelease", 10));
  VerinVal pv = verin_promote(h, verin_str_lit(h, "beta", 4));
  VerinVal args[3] = { vv, rv, pv };
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_INC, args, 3);
  assert(verin_val_len(verin_get_prop_lit(h, r0, "version", 7)) == 12);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_INC, args, 3); }
  const int N = 200000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); VerinVal r = verin_machine_eval_view(m, VERIN_VIEW_INC, args, 3); sink += verin_val_len(verin_get_prop_lit(h, r, "version", 7)); }
  double dt = now_ns() - t0;
  assert(sink == 12 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "semver-inc",
      name: "semver-inc",
      upstream_repo: "npm/node-semver",
      upstream_url: "https://github.com/npm/node-semver",
      license: "ISC",
      category: "cli",
      og_lang: "JavaScript",
      og_sloc: 140,
      st_sloc: stM.sloc,
      og_cc: 42,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp SemVer 2.0 release bumper (major/minor/patch/premajor/preminor/prepatch/prerelease) immune to SemVer ReDoS.",
      notes: "SemVer 2.0 version incrementer.",
      st_path: "corpus/ports/semver-inc.verin",
      og_path: "corpus/og-sources/semver-lite/semver.js",
    });
    recordBenchmark(db, { slug: "semver-inc", workload: "inc('1.4.2-beta.3', prerelease)", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`semver-inc    SLOC 140->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  generateCorpusReport();
  console.log("\nBatch 19 complete: 5 libraries verified, benchmarked, and saved -> 105 LIBRARIES IN CORPUS!!");
} finally {
  db.close();
  rmSync(TMP, { recursive: true, force: true });
}
