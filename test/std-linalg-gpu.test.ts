import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildNativeBinary,
  compile,
  createWasmRtMachine,
  emitNvptxIr,
  emitWgsl,
  initMachine,
} from "../src/index.ts";

function runAllThree(src: string) {
  const safeRes = compile(src, { mode: "safe", runtime: "legacy" });
  const safe = initMachine(safeRes.wasm).snapshot.output;

  const fastRes = compile(src, { mode: "fast", runtime: "wasm-rt" });
  const fm = createWasmRtMachine(fastRes.wasm, { mode: "fast" });
  let fast: unknown;
  try {
    fast = fm.snapshot.output;
  } finally {
    (fm as any).destroy?.();
  }

  const dir = mkdtempSync(join(tmpdir(), "verin-linalg-"));
  let native: unknown;
  try {
    const exe = join(dir, "linalg_prog");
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
    buildNativeBinary(fastRes.checked, { mode: "fast", kind: "exe", outPath: exe, driverCSource: driver });
    native = JSON.parse(execFileSync(exe, { encoding: "utf8" }).trim());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  return { safe, fast, native, checked: fastRes.checked };
}

function approxEq(a: number, b: number, eps = 1e-4, label = "") {
  assert.ok(Math.abs(a - b) <= eps, `${label}: expected ${a} ~= ${b} (diff=${Math.abs(a - b)})`);
}

describe("Issue #28: GPU-Accelerated Stdlib (packages/std/linalg.verin + High-Intensity Batch Offload)", () => {
  it("computes matmul, matvec, dot, and reduce.{sum,min,max} with 3-engine parity (CPU-only without use gpu)", () => {
    const src = `
      fn runOps(): record {
        // 2x3 * 3x2 = 2x2
        a = f32[6]
        a[0] = 1.0; a[1] = 2.0; a[2] = 3.0
        a[3] = 4.0; a[4] = 5.0; a[5] = 6.0
        b = f32[6]
        b[0] = 7.0; b[1] = 8.0
        b[2] = 9.0; b[3] = 10.0
        b[4] = 11.0; b[5] = 12.0
        mm = linalg.matmul(a, b, 2, 3, 2)

        x = f32[3]
        x[0] = 2.0; x[1] = -1.0; x[2] = 3.0
        mv = linalg.matvec(a, x, 2, 3)

        v1 = f32[3]; v1[0] = 1.0; v1[1] = 3.0; v1[2] = -5.0
        v2 = f32[3]; v2[0] = 4.0; v2[1] = -2.0; v2[2] = -1.0
        d = linalg.dot(v1, v2)

        return {
          mm0: mm[0], mm1: mm[1], mm2: mm[2], mm3: mm[3],
          mv0: mv[0], mv1: mv[1],
          dot: d,
          rsum: linalg.reduce.sum(mm),
          rmin: linalg.reduce.min(mm),
          rmax: linalg.reduce.max(mm)
        }
      }
      state S { return runOps() }
    `;
    const { safe, fast, native, checked } = runAllThree(src);
    const expected = {
      mm0: 58, mm1: 64, mm2: 139, mm3: 154,
      mv0: 9, mv1: 21,
      dot: 3,
      rsum: 415, rmin: 58, rmax: 154,
    };
    assert.deepEqual(safe, expected);
    assert.deepEqual(fast, expected);
    assert.deepEqual(native, expected);
    // Strict capability isolation: without `use gpu`, zero GPU kernels emitted
    assert.equal(checked.gpuMeta, undefined);
  });

  it("computes softmax, layernorm, and conv2d with 3-engine parity and emits GPU kernels under use gpu", () => {
    const src = `
      use gpu

      fn runNN(): record {
        logits = f32[4]
        logits[0] = 1.0; logits[1] = 2.0; logits[2] = 3.0; logits[3] = 4.0
        sm = linalg.softmax(logits)
        smSum = linalg.reduce.sum(sm)

        ln = linalg.layernorm(logits, 0.00001)
        lnSum = linalg.reduce.sum(ln)

        // 4x4 input convolved with 2x2 all-ones kernel -> 3x3 output
        inp = f32[16]
        for i in 0..16 { inp[i] = (i + 1) * 1.0 }
        ker = f32[4]
        for i in 0..4 { ker[i] = 1.0 }
        cv = linalg.conv2d(inp, 4, 4, ker, 2, 2)

        return {
          smSum: smSum,
          sm3: sm[3],
          lnSum: lnSum,
          ln3: ln[3],
          cv0: cv[0],
          cv8: cv[8],
          cvLen: cv.len
        }
      }
      state S { return runNN() }
    `;
    const { safe, fast, native, checked } = runAllThree(src) as any;
    for (const [label, res] of [["safe", safe], ["fast", fast], ["native", native]] as const) {
      approxEq(res.smSum, 1.0, 1e-4, `${label}.smSum`);
      approxEq(res.sm3, 0.643914, 1e-3, `${label}.sm3`);
      approxEq(res.lnSum, 0.0, 1e-4, `${label}.lnSum`);
      approxEq(res.ln3, 1.34164, 1e-3, `${label}.ln3`);
      assert.equal(res.cv0, 1 + 2 + 5 + 6); // 14
      assert.equal(res.cv8, 11 + 12 + 15 + 16); // 54
      assert.equal(res.cvLen, 9);
    }

    // Under `use gpu`, softmax/layernorm/conv2d `parallel for` loops auto-offload to verified GPU kernels!
    assert.ok((checked.gpuMeta?.kernels.length ?? 0) >= 3, "Expected >= 3 GPU kernels for softmax, layernorm, conv2d");
    const wgsl = emitWgsl(checked);
    assert.ok(wgsl.includes("@compute @workgroup_size(64, 1, 1)"));
    const ptx = emitNvptxIr(checked);
    assert.ok(ptx.includes("ptx_kernel"));
  });

  it("computes radix-2 FFT and O(N) LSD radixSort with 3-engine parity", () => {
    const src = `
      fn runFftAndSort(): record {
        // 8-point constant signal [1, 1, 1, 1, 1, 1, 1, 1] -> DC bin = 8, all AC bins = 0
        re = f64[8]
        im = f64[8]
        for i in 0..8 { re[i] = 1.0; im[i] = 0.0 }
        spec = linalg.fft(re, im)

        xs = u32[6]
        xs[0] = 3000000000
        xs[1] = 42
        xs[2] = 999999
        xs[3] = 0
        xs[4] = 4294967295
        xs[5] = 7
        sorted = linalg.radixSort(xs)

        return {
          dcRe: spec[0],
          dcIm: spec[1],
          ac1Re: spec[2],
          ac1Im: spec[3],
          s0: sorted[0], s1: sorted[1], s2: sorted[2],
          s3: sorted[3], s4: sorted[4], s5: sorted[5]
        }
      }
      state S { return runFftAndSort() }
    `;
    const { safe, fast, native } = runAllThree(src) as any;
    for (const [label, res] of [["safe", safe], ["fast", fast], ["native", native]] as const) {
      approxEq(res.dcRe, 8.0, 1e-6, `${label}.dcRe`);
      approxEq(res.dcIm, 0.0, 1e-6, `${label}.dcIm`);
      approxEq(res.ac1Re, 0.0, 1e-6, `${label}.ac1Re`);
      approxEq(res.ac1Im, 0.0, 1e-6, `${label}.ac1Im`);
      assert.deepEqual(
        [res.s0, res.s1, res.s2, res.s3, res.s4, res.s5],
        [0, 7, 42, 999999, 3000000000, 4294967295],
      );
    }
  });

  it("runs selective batch GPU offload in ip, data, and crypto stdlib while keeping single-message crypto on CPU SIMD", () => {
    const src = `
      use gpu

      fn runBatchStd(): record {
        // 1. ip.cidr.filterBatch: 10.0.0.0/8 (0x0a000000 / 0xff000000) & 192.168.0.0/16 (0xc0a80000 / 0xffff0000)
        ips = u32[4]
        ips[0] = 0x0a010203
        ips[1] = 0x08080808
        ips[2] = 0xc0a80105
        ips[3] = 0x01010101
        nets = u32[2]; nets[0] = 0x0a000000; nets[1] = 0xc0a80000
        masks = u32[2]; masks[0] = 0xff000000; masks[1] = 0xffff0000
        ipHits = ip.cidr.filterBatch(ips, nets, masks)

        // 2. data.col.{whereGt, sumWhereGt, countWhereGt}
        col = f64[5]
        col[0] = 1.0; col[1] = 10.5; col[2] = 3.0; col[3] = 20.5; col[4] = 5.0
        colSum = data.col.sumWhereGt(col, 5.0)
        colCnt = data.col.countWhereGt(col, 5.0)

        // 3. crypto.batch.{xorCtr, pbkdf2Mix} + CPU-SIMD sha256
        d = u32[4]; ks = u32[4]
        for i in 0..4 { d[i] = i + 1; ks[i] = 0x00ff00ff }
        xored = crypto.batch.xorCtr(d, ks)
        roundtrip = crypto.batch.xorCtr(xored, ks)
        mixed = crypto.batch.pbkdf2Mix(d, 4)
        h = crypto.sha256("verin")

        return {
          ipMask: ipHits[0] * 1000 + ipHits[1] * 100 + ipHits[2] * 10 + ipHits[3],
          colSum: colSum,
          colCnt: colCnt,
          rt0: roundtrip[0], rt3: roundtrip[3],
          mix0: mixed[0], mix3: mixed[3],
          shaPrefix: h.slice(0, 8)
        }
      }
      state S { return runBatchStd() }
    `;
    const { safe, fast, native, checked } = runAllThree(src) as any;
    assert.deepEqual(safe, fast);
    assert.deepEqual(fast, native);
    assert.equal(safe.ipMask, 1010);
    assert.equal(safe.colSum, 31);
    assert.equal(safe.colCnt, 2);
    assert.equal(safe.rt0, 1);
    assert.equal(safe.rt3, 4);
    assert.ok(safe.mix0 !== 1 && safe.mix3 !== 4);

    // Batch stdlib functions synthesized GPU kernels, while crypto.sha256 stayed strictly CPU SIMD!
    const kNames = (checked.gpuMeta?.kernels ?? []).map((k) => k.name);
    assert.ok(kNames.some((n) => n.includes("cidrFilterBatch")), `Expected cidrFilterBatch GPU kernel, got: ${kNames}`);
    assert.ok(kNames.some((n) => n.includes("colWhereGt")), `Expected colWhereGt GPU kernel, got: ${kNames}`);
    assert.ok(kNames.some((n) => n.includes("batchXorCtr")), `Expected batchXorCtr GPU kernel, got: ${kNames}`);
    assert.ok(kNames.some((n) => n.includes("batchPbkdf2Mix")), `Expected batchPbkdf2Mix GPU kernel, got: ${kNames}`);
    assert.ok(!kNames.some((n) => n.includes("sha256")), `Single-message sha256 must stay strictly on CPU SIMD`);
  });
});
