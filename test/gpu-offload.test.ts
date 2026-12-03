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

  const dir = mkdtempSync(join(tmpdir(), "verin-gpu-offload-"));
  let native: unknown;
  try {
    const exe = join(dir, "offload_prog");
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

describe("Issue #27: Automatic GPU Offload, Auto-SoA Coalescing, & Kernel Fusion", () => {
  it("enforces strict capability isolation: zero GPU offload when `use gpu` is absent", () => {
    const src = `
      fn compute(n: int): f64 {
        xs = f32[n]
        out = f32[n]
        for i in 0..n { xs[i] = i * 1.0 }
        parallel for i in 0..n {
          out[i] = xs[i] * 2.0 + 1.0
        }
        s = 0.0
        for i in 0..n { s += out[i] }
        return s
      }
      state Start { return compute(64) }
    `;
    const { safe, fast, native, checked } = runAllThree(src);
    // sum_{i=0..63} (2*i + 1) = 64^2 = 4096
    assert.equal(safe, 4096);
    assert.equal(fast, 4096);
    assert.equal(native, 4096);
    assert.equal(checked.gpuMeta, undefined, "Expected zero GPU metadata when `use gpu` is not declared");
  });

  it("auto-offloads pure `parallel for` under `use gpu` with cost-threshold guard, WGSL/PTX output, and 3-engine parity", () => {
    const src = `
      use gpu

      fn compute(n: int): f64 {
        xs = f32[n]
        ys = f32[n]
        out = f32[n]
        for i in 0..n {
          xs[i] = i * 1.0
          ys[i] = 3.0
        }
        parallel for i in 0..n {
          out[i] = xs[i] * 2.0 + ys[i]
        }
        s = 0.0
        for i in 0..n { s += out[i] }
        return s
      }
      state Start { return compute(64) }
    `;
    const { safe, fast, native, checked } = runAllThree(src);
    // sum_{i=0..63} (2*i + 3) = 4032 + 192 = 4224
    assert.equal(safe, 4224);
    assert.equal(fast, 4224);
    assert.equal(native, 4224);

    assert.equal(checked.gpuMeta?.kernels.length, 1);
    const k = checked.gpuMeta!.kernels[0]!;
    assert.equal(k.autoOffloaded, true);
    assert.equal(k.gpuThreshold, 100000);
    const wgsl = emitWgsl(checked);
    assert.ok(wgsl.includes("@compute @workgroup_size(64, 1, 1)"));
    assert.ok(wgsl.includes("var<storage, read_write> out: array<f32>"));
    const ptx = emitNvptxIr(checked);
    assert.ok(ptx.includes("define ptx_kernel void @__auto_gpu_compute_0("));
  });

  it("auto-promotes non-`aos` `Struct[]` to columnar `soa Struct[]` for GPU warp coalescing", () => {
    const src = `
      use gpu

      struct Body {
        px: f32,
        vx: f32
      }

      fn stepBodies(): f64 {
        // Plain Body[8] without explicit soa -> auto-promoted to soa Body[] under use gpu!
        bs = Body[8]
        for i in 0..8 {
          bs[i].px = i * 1.0
          bs[i].vx = 2.0
        }
        gpu.batch(var bs) {
          parallel for i in 0..8 {
            bs[i].px = bs[i].px + bs[i].vx * 3.0
          }
        }
        total = 0.0
        for i in 0..8 {
          total += bs[i].px
        }
        return total
      }

      state Start { return stepBodies() }
    `;
    const { safe, fast, native, checked } = runAllThree(src);
    // sum_{i=0..7} (i + 6) = 28 + 48 = 76
    assert.equal(safe, 76);
    assert.equal(fast, 76);
    assert.equal(native, 76);

    assert.ok(
      checked.gpuMeta?.autoSoaPromoted?.some((s) => s.includes("Body[] -> soa Body[]")),
      `Expected Auto-SoA promotion, got: ${JSON.stringify(checked.gpuMeta?.autoSoaPromoted)}`,
    );
    const wgsl = emitWgsl(checked);
    assert.ok(wgsl.includes("bs_px: array<f32>"), `Expected coalesced bs_px column in WGSL:\n${wgsl}`);
    assert.ok(wgsl.includes("bs_vx: array<f32>"), `Expected coalesced bs_vx column in WGSL:\n${wgsl}`);
  });

  it("fuses 3 consecutive element-wise `parallel for` loops inside `gpu.batch` into 1 kernel and eliminates dead intermediates", () => {
    const src = `
      use gpu

      fn fusedPipeline(n: int): f64 {
        a = f32[n]
        b = f32[n]
        out = f32[n]
        for i in 0..n {
          a[i] = i * 1.0
          b[i] = 2.0
        }
        gpu.batch(a, b, var out) {
          t1 = f32[n]
          t2 = f32[n]
          parallel for i in 0..n {
            t1[i] = a[i] * 2.0
          }
          parallel for i in 0..n {
            t2[i] = t1[i] + 1.0
          }
          parallel for i in 0..n {
            out[i] = t2[i] * b[i]
          }
        }
        total = 0.0
        for i in 0..n {
          total += out[i]
        }
        return total
      }

      state Start { return fusedPipeline(32) }
    `;
    const { safe, fast, native, checked } = runAllThree(src);
    // out[i] = (2*i + 1) * 2 = 4*i + 2; sum_{i=0..31} = 4*496 + 64 = 2048
    assert.equal(safe, 2048);
    assert.equal(fast, 2048);
    assert.equal(native, 2048);

    // Must be fused into exactly 1 GPU kernel with t1 and t2 completely eliminated!
    assert.equal(checked.gpuMeta?.kernels.length, 1, "Expected 3 loops fused into 1 single GPU kernel");
    const fk = checked.gpuMeta!.kernels[0]!;
    assert.equal(fk.fused, true);
    assert.equal(fk.fusedLoopCount, 3);
    assert.deepEqual(fk.eliminatedIntermediates, ["t1", "t2"]);

    const wgsl = emitWgsl(checked);
    assert.ok(!wgsl.includes("var<storage, read_write> t1"), "Dead intermediate t1 should be eliminated from WGSL");
    assert.ok(!wgsl.includes("var<storage, read_write> t2"), "Dead intermediate t2 should be eliminated from WGSL");
    assert.ok(wgsl.includes("__fused_t1") && wgsl.includes("__fused_t2"), "Register-local fused scalars expected in WGSL");
  });

  it("does NOT fuse when intermediate buffer is live afterward or read with non-pointwise stencil", () => {
    const src = `
      use gpu

      fn noFuse(n: int): f64 {
        a = f32[n]
        out = f32[n]
        for i in 0..n { a[i] = i * 1.0 }
        kept = 0.0
        gpu.batch(a, var out) {
          tmp = f32[n]
          parallel for i in 0..n {
            tmp[i] = a[i] + 1.0
          }
          parallel for i in 0..n {
            out[i] = tmp[i] * 2.0
          }
          kept = tmp[0]
        }
        return out[3] + kept
      }

      state Start { return noFuse(8) }
    `;
    const { safe, fast, native, checked } = runAllThree(src);
    // tmp[0] = 1.0, out[3] = (3 + 1) * 2 = 8.0 -> 9.0
    assert.equal(safe, 9);
    assert.equal(fast, 9);
    assert.equal(native, 9);
    assert.equal(checked.gpuMeta?.kernels.length, 2, "Live intermediate must NOT be fused/eliminated");
    assert.equal(checked.gpuMeta!.kernels[0]!.fused, false);
  });
});
