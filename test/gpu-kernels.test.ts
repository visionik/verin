import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildNativeBinary,
  check,
  compile,
  createWasmRtMachine,
  emitAmdgpuIr,
  emitGpuFormalProofs,
  emitNvptxIr,
  emitWgsl,
  initMachine,
  parse,
} from "../src/index.ts";

function runAllThree(src: string): { safe: unknown; fast: unknown; native: unknown; checked: ReturnType<typeof check> } {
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

  const dir = mkdtempSync(join(tmpdir(), "verin-gpu-"));
  let native: unknown;
  try {
    const exe = join(dir, "gpu_prog");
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

describe("Issue #26: Formally Verified Portable GPU Kernels", () => {
  it("compiles and runs `kernel fn saxpy` across all 3 engines + emits WGSL, NVPTX, AMDGPU, and Z3/Lean proofs", () => {
    const src = `
      use gpu

      kernel fn saxpy(a: f32, x: f32[], y: f32[], out: f32[]) {
        i = gpu.gid.x()
        if i < out.len {
          out[i] = a * x[i] + y[i]
        }
      }

      state Run {
        n = 128
        xs = f32[n]
        ys = f32[n]
        out = f32[n]
        for i in 0..n {
          xs[i] = i * 1.0
          ys[i] = 2.0
        }
        gpu.run(saxpy, grid: n, args: (3.0, xs, ys, out))
        total = 0.0
        for i in 0..n {
          total += out[i]
        }
        return total
      }
    `;
    const { safe, fast, native, checked } = runAllThree(src);
    // sum_{i=0..127} (3*i + 2) = 3 * 127 * 128 / 2 + 256 = 24640
    assert.equal(safe, 24640);
    assert.equal(fast, 24640);
    assert.equal(native, 24640);

    // Proof metadata
    assert.equal(checked.gpuMeta?.kernels.length, 1);
    const km = checked.gpuMeta!.kernels[0]!;
    assert.ok(km.provenBoundsChecks >= 3, `Expected >= 3 proven bounds checks, got ${km.provenBoundsChecks}`);
    assert.deepEqual(km.disjointWriteBuffers, ["out"]);

    // WebGPU WGSL
    const wgsl = emitWgsl(checked);
    assert.ok(wgsl.includes("@compute @workgroup_size(64, 1, 1)"));
    assert.ok(wgsl.includes("var<storage, read> x: array<f32>"));
    assert.ok(wgsl.includes("var<storage, read_write> out: array<f32>"));
    assert.ok(wgsl.includes("var<uniform> _params"));
    assert.ok(wgsl.includes("arrayLength(&out)"));

    // LLVM NVPTX & AMDGPU
    const ptx = emitNvptxIr(checked);
    assert.ok(ptx.includes('target triple = "nvptx64-nvidia-cuda"'));
    assert.ok(ptx.includes("define ptx_kernel void @saxpy("));
    assert.ok(ptx.includes("!nvvm.annotations"));
    const amd = emitAmdgpuIr(checked);
    assert.ok(amd.includes('target triple = "amdgcn-amd-amdhsa"'));
    assert.ok(amd.includes("define amdgpu_kernel void @saxpy("));

    // Z3 & Lean 4 obligations
    const proofs = emitGpuFormalProofs(checked);
    assert.ok(proofs.smt2.includes("(check-sat)"));
    assert.ok(proofs.lean4.includes("theorem saxpy_disjoint_writes"));
  });

  it("supports Auto-SoA `soa Particle[]` kernels inside `gpu.batch(var ps)` with 3-engine parity & coalesced WGSL", () => {
    const src = `
      use gpu

      struct Particle {
        px: f32,
        py: f32,
        vx: f32,
        vy: f32
      }

      kernel fn stepParticles(var ps: soa Particle[], dt: f32) {
        i = gpu.gid.x()
        if i < ps.len {
          ps.px[i] += ps.vx[i] * dt
          ps.py[i] += ps.vy[i] * dt
        }
      }

      fn runSim(): f64 {
        ps = soa Particle[4]
        for i in 0..4 {
          ps.px[i] = i * 1.0
          ps.py[i] = 0.0
          ps.vx[i] = 2.0
          ps.vy[i] = 1.0
        }
        gpu.batch(var ps) {
          for step in 0..10 {
            gpu.run(stepParticles, grid: ps.len, args: (ps, 0.5))
          }
        }
        sumX = 0.0
        sumY = 0.0
        for i in 0..4 {
          sumX += ps.px[i]
          sumY += ps.py[i]
        }
        return sumX + sumY
      }

      state Simulating {
        return runSim()
      }
    `;
    const { safe, fast, native, checked } = runAllThree(src);
    // After 10 steps of dt=0.5: each px increases by 10.0 -> (0+1+2+3) + 40 = 46; each py increases by 5.0 -> 20; total = 66
    assert.equal(safe, 66);
    assert.equal(fast, 66);
    assert.equal(native, 66);
    assert.equal(checked.gpuMeta?.batchCount, 1);

    const wgsl = emitWgsl(checked);
    assert.ok(wgsl.includes("ps_px: array<f32>"), `Expected Auto-SoA ps_px binding in WGSL:\n${wgsl}`);
    assert.ok(wgsl.includes("ps_vx: array<f32>"));
    assert.ok(wgsl.includes("ps_px[i] += (ps_vx[i] * _params.dt)"));
  });

  it("executes 2D tiled `kernel(tile: 4x4) fn matmul` with `shared` memory and `gpu.barrier()` identically across all 3 engines", () => {
    const src = `
      use gpu

      kernel(tile: 4x4) fn matmul(a: f32[], b: f32[], out: f32[], n: int) {
        shared ta = f32[16]
        shared tb = f32[16]
        tx = gpu.lid.x()
        ty = gpu.lid.y()
        row = gpu.gid.y()
        col = gpu.gid.x()
        acc: f32 = 0.0
        t = 0
        while t < n {
          ta[ty * 4 + tx] = (row < n && t + tx < n) ? a[row * n + t + tx] : 0.0
          tb[ty * 4 + tx] = (col < n && t + ty < n) ? b[(t + ty) * n + col] : 0.0
          gpu.barrier()
          for k in 0..4 {
            acc += ta[ty * 4 + k] * tb[k * 4 + tx]
          }
          gpu.barrier()
          t += 4
        }
        if row < n && col < n {
          out[row * n + col] = acc
        }
      }

      state Run {
        // Non-multiple of tile size (6x6 with 4x4 tiles) tests both full & partial boundary tiles!
        n = 6
        a = f32[36]
        b = f32[36]
        out = f32[36]
        for r in 0..n {
          for c in 0..n {
            a[r * n + c] = (r + 1) * 1.0
            b[r * n + c] = (c + 1) * 1.0
          }
        }
        gpu.run(matmul, grid: (n, n), args: (a, b, out, n))
        // out[r][c] = sum_{k=0..5} (r+1)*(c+1) = 6 * (r+1) * (c+1)
        // sum over r,c in 0..5 = 6 * (21) * (21) = 2646
        total = 0.0
        for i in 0..36 {
          total += out[i]
        }
        return total
      }
    `;
    const { safe, fast, native, checked } = runAllThree(src);
    assert.equal(safe, 2646);
    assert.equal(fast, 2646);
    assert.equal(native, 2646);

    const km = checked.gpuMeta!.kernels[0]!;
    assert.deepEqual(km.tileSize, [4, 4, 1]);
    assert.equal(km.usesBarrier, true);
    assert.equal(km.barrierCount, 2);

    const wgsl = emitWgsl(checked);
    assert.ok(wgsl.includes("@compute @workgroup_size(4, 4, 1)"));
    assert.ok(wgsl.includes("var<workgroup> ta: array<f32, 16>;"));
    assert.ok(wgsl.includes("workgroupBarrier();"));
    assert.ok(wgsl.includes("while ((t < _params.n))"));

    const ptx = emitNvptxIr(checked);
    assert.ok(ptx.includes("addrspace(3) global [16 x float]"));
    assert.ok(ptx.includes("call void @llvm.nvvm.barrier0()"));

    const amd = emitAmdgpuIr(checked);
    assert.ok(amd.includes("call void @llvm.amdgcn.s.barrier()"));
  });

  it("supports `gpu.atomic.add` in kernels across all 3 engines + WGSL", () => {
    const src = `
      use gpu

      kernel fn histogram(vals: i32[], hist: i32[]) {
        i = gpu.gid.x()
        if i < vals.len {
          bin = vals[i] % 4
          gpu.atomic.add(hist, bin, 1)
        }
      }

      state Run {
        vals = i32[12]
        hist = i32[4]
        for i in 0..12 {
          vals[i] = i
        }
        gpu.run(histogram, grid: 12, args: (vals, hist))
        return hist[0] * 1000 + hist[1] * 100 + hist[2] * 10 + hist[3]
      }
    `;
    const { safe, fast, native, checked } = runAllThree(src);
    assert.equal(safe, 3333);
    assert.equal(fast, 3333);
    assert.equal(native, 3333);
    const wgsl = emitWgsl(checked);
    assert.ok(wgsl.includes("atomic<i32>"));
    assert.ok(wgsl.includes("atomicAdd(&hist[bin], 1)"));
  });

  it("rejects GPU data races, warp-divergent barriers, missing `use gpu`, and illegal kernel ops at compile time", () => {
    const cases: Array<{ name: string; src: string; expectSub: string }> = [
      {
        name: "missing use gpu capability",
        src: `
          kernel fn k(out: f32[]) {
            i = gpu.gid.x()
            if i < out.len { out[i] = 1.0 }
          }
          state S {
            out = f32[8]
            gpu.run(k, grid: 8, args: (out))
            return out[0]
          }
        `,
        expectSub: "without 'use gpu' declaration",
      },
      {
        name: "Proof 2: GPU data race (constant write index)",
        src: `
          use gpu
          kernel fn racy(out: f32[]) {
            i = gpu.gid.x()
            out[0] = i * 1.0
          }
          state S { return 0 }
        `,
        expectSub: "GPU data race in kernel 'racy'",
      },
      {
        name: "Proof 2: GPU data race (conflicting write shifts)",
        src: `
          use gpu
          kernel fn racyShift(out: f32[]) {
            i = gpu.gid.x()
            if i + 1 < out.len {
              out[i] = 1.0
              out[i + 1] = 2.0
            }
          }
          state S { return 0 }
        `,
        expectSub: "conflicting write patterns",
      },
      {
        name: "Proof 3: Warp deadlock (barrier inside thread-dependent if)",
        src: `
          use gpu
          kernel(tile: 16) fn deadlock(out: f32[]) {
            i = gpu.gid.x()
            if i < out.len {
              gpu.barrier()
              out[i] = 1.0
            }
          }
          state S { return 0 }
        `,
        expectSub: "GPU warp deadlock in kernel 'deadlock'",
      },
      {
        name: "shared array outside kernel fn",
        src: `
          state S {
            shared buf = f32[16]
            return 0
          }
        `,
        expectSub: "'shared' array 'buf' can only be declared inside a 'kernel fn'",
      },
      {
        name: "durable var access inside kernel fn",
        src: `
          use gpu
          var g = 10
          kernel fn badDur(out: f32[]) {
            i = gpu.gid.x()
            if i < out.len { out[i] = g * 1.0 }
          }
          state S { return 0 }
        `,
        expectSub: "cannot access durable machine var 'g'",
      },
    ];
    for (const c of cases) {
      const checked = check(parse(c.src));
      const errs = checked.diagnostics.filter((d) => d.severity === "error");
      assert.ok(
        errs.some((e) => e.message.includes(c.expectSub)),
        `${c.name}: expected error containing "${c.expectSub}", got: ${errs.map((e) => e.message).join("; ")}`,
      );
    }
  });
});
