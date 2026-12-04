import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildNativeBinary,
  check,
  compile,
  emitGpuDescriptors,
  packKernelUniforms,
  parse,
  validateWgslStatic,
  WebGpuRuntime,
  type WebGpuLike,
} from "../src/index.ts";

const ROOT = resolve(import.meta.dirname, "..");

/**
 * In-memory mock W3C WebGPU device implementing real storage/uniform buffers,
 * copyBufferToBuffer, mapAsync, and pluggable compute kernel simulation.
 */
function createMockWebGpu(
  onDispatch: (info: {
    entryPoint: string;
    wgsl: string;
    workgroups: [number, number, number];
    bindings: Map<number, Uint8Array>;
  }) => void,
) {
  const stats = {
    shaderModules: 0,
    pipelines: 0,
    encoders: 0,
    dispatches: 0,
    buffersCreated: 0,
    buffersDestroyed: 0,
  };

  interface MockBuf {
    size: number;
    usage: number;
    bytes: Uint8Array;
    destroyed: boolean;
    mapAsync(mode: number): Promise<void>;
    getMappedRange(offset?: number, size?: number): ArrayBuffer;
    unmap(): void;
    destroy(): void;
  }

  const gpu: WebGpuLike = {
    async requestAdapter() {
      return {
        info: { vendor: "verin-mock", architecture: "sim-gpu", description: "Mock WebGPU Compute Adapter" },
        async requestDevice() {
          return {
            createShaderModule(desc) {
              stats.shaderModules++;
              return { code: desc.code, label: desc.label };
            },
            createComputePipeline(desc) {
              stats.pipelines++;
              return {
                module: desc.compute.module as { code: string },
                entryPoint: desc.compute.entryPoint,
                getBindGroupLayout() {
                  return { group: 0 };
                },
              } as any;
            },
            createBuffer(desc) {
              stats.buffersCreated++;
              const bytes = new Uint8Array(desc.size);
              const buf: MockBuf = {
                size: desc.size,
                usage: desc.usage,
                bytes,
                destroyed: false,
                async mapAsync() {},
                getMappedRange(offset = 0, size = desc.size) {
                  return bytes.buffer.slice(offset, offset + size);
                },
                unmap() {},
                destroy() {
                  if (!this.destroyed) {
                    this.destroyed = true;
                    stats.buffersDestroyed++;
                  }
                },
              };
              return buf;
            },
            createBindGroup(desc) {
              const map = new Map<number, MockBuf>();
              for (const e of desc.entries) map.set(e.binding, e.resource.buffer as MockBuf);
              return { map };
            },
            createCommandEncoder() {
              stats.encoders++;
              const ops: Array<() => void> = [];
              return {
                beginComputePass() {
                  let curPipe: any = null;
                  let curBg: any = null;
                  return {
                    setPipeline(p) { curPipe = p; },
                    setBindGroup(_idx, bg) { curBg = bg; },
                    dispatchWorkgroups(x, y = 1, z = 1) {
                      const p = curPipe;
                      const bg = curBg;
                      ops.push(() => {
                        stats.dispatches++;
                        const bindings = new Map<number, Uint8Array>();
                        for (const [k, b] of bg.map.entries()) bindings.set(k, b.bytes);
                        onDispatch({
                          entryPoint: p.entryPoint,
                          wgsl: p.module.code,
                          workgroups: [x, y, z],
                          bindings,
                        });
                      });
                    },
                    end() {},
                  };
                },
                copyBufferToBuffer(src, srcOff, dst, dstOff, size) {
                  ops.push(() => {
                    const s = (src as MockBuf).bytes;
                    const d = (dst as MockBuf).bytes;
                    d.set(s.subarray(srcOff, srcOff + size), dstOff);
                  });
                },
                finish() {
                  return { ops };
                },
              };
            },
            queue: {
              writeBuffer(buf, bufOff, data, dataOff = 0, size?: number) {
                const src =
                  data instanceof ArrayBuffer
                    ? new Uint8Array(data, dataOff, size ?? data.byteLength - dataOff)
                    : new Uint8Array(data.buffer, data.byteOffset + dataOff, size ?? data.byteLength - dataOff);
                (buf as MockBuf).bytes.set(src, bufOff);
              },
              submit(cmdBufs) {
                for (const cb of cmdBufs as Array<{ ops: Array<() => void> }>) {
                  for (const op of cb.ops) op();
                }
              },
            },
          };
        },
      };
    },
  };

  return { gpu, stats };
}

describe("WebGPU Phase 1 & Phase 2: WGSL Audit, Browser Runtime & Native --gpu webgpu", () => {
  it("Phase 1a: validates strict WGSL output & descriptor layout across scalar, bool uniform, shift, tiled matmul, and Auto-SoA kernels", () => {
    const src = `
      use gpu

      struct Particle { px: f32, vx: f32 }

      kernel fn edgeCases(a: f32, flag: bool, shiftAmt: i32, xs: i32[], out: f32[]) {
        i = gpu.gid.x()
        if i < out.len {
          if flag {
            v = xs[i].shl(shiftAmt)
            out[i] = float(v) + a
          } else {
            v = xs[i].shr(shiftAmt)
            out[i] = float(v) - a
          }
        }
      }

      kernel(tile: 4x4) fn tiledMatmul(a: f32[], b: f32[], c: f32[], n: int) {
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
          c[row * n + col] = acc
        }
      }

      kernel fn moveParticles(var ps: soa Particle[], dt: f32) {
        i = gpu.gid.x()
        if i < ps.len {
          ps.px[i] += ps.vx[i] * dt
        }
      }

      state Start { return 0 }
    `;
    const checked = check(parse(src));
    assert.equal(checked.diagnostics.filter((d) => d.severity === "error").length, 0);

    const descs = emitGpuDescriptors(checked);
    assert.equal(descs.length, 3);

    for (const d of descs) {
      const v = validateWgslStatic(d.wgsl);
      assert.equal(v.ok, true, `Kernel ${d.name} failed strict WGSL validation: ${v.errors.join("; ")}\n${d.wgsl}`);
    }

    // edgeCases: bool uniform encoded as u32, shift RHS wrapped in u32(...), float() -> f32(), block-scoped `var v` in both branches
    const edge = descs[0]!;
    assert.ok(edge.wgsl.includes("flag: u32,"), "bool uniform must lower to host-shareable u32");
    assert.ok(edge.wgsl.includes("(_params.flag != 0u)"), "bool uniform read must compare != 0u");
    assert.ok(edge.wgsl.includes("<< u32(_params.shiftAmt)"), "shift RHS must be u32 in WGSL");
    assert.ok(edge.wgsl.includes("f32(v)"), "float(...) cast must lower to WGSL f32(...)");
    assert.equal((edge.wgsl.match(/var v =/g) ?? []).length, 2, "if/else branches must each declare block-scoped var v");
    assert.equal(edge.uniforms?.byteLength, 16, "uniform buffer must be 16-byte aligned");

    // Verify uniform byte packing for [a=2.5, flag=true, shiftAmt=3]
    const ub = packKernelUniforms(edge, [2.5, true, 3, [], []])!;
    const dv = new DataView(ub);
    assert.equal(dv.getFloat32(0, true), 2.5);
    assert.equal(dv.getUint32(4, true), 1);
    assert.equal(dv.getInt32(8, true), 3);

    // tiledMatmul: c must be marked read_write via body write scan
    const mm = descs[1]!;
    assert.ok(mm.wgsl.includes("var<storage, read_write> c: array<f32>"));

    // moveParticles: Auto-SoA 2 bindings + 1 uniform
    const mp = descs[2]!;
    assert.equal(mp.bindings.length, 2);
    assert.equal(mp.bindings[0]!.soaField, "px");
    assert.equal(mp.bindings[1]!.soaField, "vx");
  });

  it("Phase 1b: WebGpuRuntime dispatches kernels, caches pipelines, executes runBatch in 1 encoder, and falls back to CPU cleanly", async () => {
    const src = `
      use gpu
      kernel fn saxpy(a: f32, x: f32[], y: f32[], out: f32[]) {
        i = gpu.gid.x()
        if i < out.len { out[i] = a * x[i] + y[i] }
      }
      state Start { return 0 }
    `;
    const checked = check(parse(src));
    const desc = emitGpuDescriptors(checked)[0]!;

    const { gpu, stats } = createMockWebGpu(({ entryPoint, workgroups, bindings }) => {
      assert.equal(entryPoint, "saxpy");
      assert.deepEqual(workgroups, [2, 1, 1]);
      const x = new Float32Array(bindings.get(0)!.buffer);
      const y = new Float32Array(bindings.get(1)!.buffer);
      const out = new Float32Array(bindings.get(2)!.buffer);
      const uDv = new DataView(bindings.get(3)!.buffer);
      const a = uDv.getFloat32(0, true);
      for (let i = 0; i < out.length; i++) out[i] = a * x[i]! + y[i]!;
    });

    const rt = new WebGpuRuntime();
    assert.equal(await rt.init(gpu), true);
    assert.equal(rt.isAvailable(), true);

    const n = 128;
    const x = new Float32Array(n);
    const y = new Float32Array(n);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) { x[i] = i; y[i] = 2; }

    const r1 = await rt.dispatchKernel(desc, n, [3.0, x, y, out]);
    assert.equal(r1.backend, "webgpu");
    assert.deepEqual(r1.workgroups, [2, 1, 1]);
    let sum = 0;
    for (let i = 0; i < n; i++) sum += out[i]!;
    assert.equal(sum, 24640);
    assert.equal(stats.pipelines, 1);
    assert.equal(stats.buffersCreated, stats.buffersDestroyed, "all temp WebGPU buffers must be destroyed");

    // Second dispatch reuses cached pipeline + runBatch runs 2 steps in 1 encoder
    const r2 = await rt.runBatch([
      { desc, grid: n, args: [2.0, x, y, out] },
      { desc, grid: n, args: [1.0, out, y, out] },
    ]);
    assert.equal(r2.backend, "webgpu");
    assert.equal(stats.pipelines, 1, "pipeline must be cached across dispatches");
    assert.equal(stats.encoders, 2, "runBatch must use 1 encoder for 2 steps");
    assert.equal(stats.dispatches, 3);
    // out[i] = 1 * (2*i + 2) + 2 = 2*i + 4
    assert.equal(out[0], 4);
    assert.equal(out[10], 24);

    // Fallback when navigator.gpu is null
    const noGpuRt = new WebGpuRuntime();
    assert.equal(await noGpuRt.init(null), false);
    let cpuRan = false;
    const fb = await noGpuRt.dispatchWithFallback(desc, n, [3.0, x, y, out], () => { cpuRan = true; });
    assert.equal(fb.backend, "cpu-fallback");
    assert.equal(cpuRan, true);
  });

  it("Phase 2: native `--gpu webgpu` binary falls back cleanly without libwgpu_native AND executes via dlopen mock webgpu.h library", () => {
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

    const compiled = compile(src, { mode: "fast", runtime: "wasm-rt" });
    const dir = mkdtempSync(join(tmpdir(), "verin-webgpu-native-"));
    try {
      const exe = join(dir, "saxpy_webgpu");
      const driver = `#include "machine.h"
#include "verin_gpu.h"
#include <stdio.h>
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal j = verin_json_encode(h, h->output);
  VerinStr* s = (VerinStr*)(uintptr_t)(j & VERIN_PTR_MASK);
  printf("%s|", verin_gpu_backend_name());
  fwrite(s->ptr, 1, s->len, stdout);
  verin_machine_free(m);
  verin_gpu_shutdown();
  return 0;
}`;
      buildNativeBinary(compiled.checked, {
        mode: "fast",
        kind: "exe",
        gpu: "webgpu",
        outPath: exe,
        driverCSource: driver,
      });

      // 2a. Headless CPU fallback when libwgpu_native is unavailable
      const fbOut = execFileSync(exe, {
        encoding: "utf8",
        env: { ...process.env, VERIN_WGPU_LIB: "/nonexistent/libwgpu_native.so" },
      }).trim();
      assert.equal(fbOut, "cpu-fallback|24640");

      // 2b. Build a real C shared library implementing standard webgpu.h C ABI and load via VERIN_WGPU_LIB
      const mockC = join(dir, "mock_wgpu.c");
      const mockSo = join(dir, "libwgpu_native_mock.so");
      const traceFile = join(dir, "wgpu_trace.txt");
      writeFileSync(
        mockC,
        `#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>

typedef struct { const void* next; uint32_t sType; } Chained;
typedef struct { Chained chain; const char* code; } WgslDesc;
typedef struct { const Chained* nextInChain; const char* label; } SmDesc;
typedef struct { const Chained* nextInChain; void* mod; const char* entry; size_t nc; const void* cs; } StageDesc;
typedef struct { const Chained* nextInChain; const char* label; void* layout; StageDesc compute; } CpDesc;
typedef struct { const Chained* nextInChain; const char* label; uint32_t usage; uint64_t size; uint32_t mapped; } BufDesc;
typedef struct { const Chained* nextInChain; uint32_t binding; void* buffer; uint64_t offset; uint64_t size; void* s; void* tv; } BgEntry;
typedef struct { const Chained* nextInChain; const char* label; void* layout; size_t count; const BgEntry* entries; } BgDesc;

typedef struct MockBuf { uint8_t* data; size_t size; } MockBuf;
typedef struct MockBg { MockBuf* b[8]; uint32_t count; } MockBg;
typedef struct MockEnc {
  MockBg* bg;
  uint32_t dx, dy, dz;
  MockBuf* copy_src[8];
  MockBuf* copy_dst[8];
  size_t copy_sz[8];
  int ncopies;
} MockEnc;

static int g_dummy = 1;
static char g_last_wgsl[4096];

void* wgpuCreateInstance(const void* d) { (void)d; return &g_dummy; }
void wgpuInstanceRequestAdapter(void* i, const void* o, void (*cb)(uint32_t, void*, const char*, void*), void* ud) {
  (void)i; (void)o; cb(0, &g_dummy, NULL, ud);
}
void wgpuAdapterRequestDevice(void* a, const void* d, void (*cb)(uint32_t, void*, const char*, void*), void* ud) {
  (void)a; (void)d; cb(0, &g_dummy, NULL, ud);
}
void* wgpuDeviceGetQueue(void* d) { (void)d; return &g_dummy; }
void* wgpuDeviceCreateShaderModule(void* d, const SmDesc* desc) {
  (void)d;
  if (desc && desc->nextInChain) {
    const WgslDesc* w = (const WgslDesc*)desc->nextInChain;
    if (w->code) strncpy(g_last_wgsl, w->code, sizeof(g_last_wgsl) - 1);
  }
  return &g_dummy;
}
void* wgpuDeviceCreateComputePipeline(void* d, const CpDesc* desc) { (void)d; (void)desc; return &g_dummy; }
void* wgpuComputePipelineGetBindGroupLayout(void* p, uint32_t idx) { (void)p; (void)idx; return &g_dummy; }
void* wgpuDeviceCreateBuffer(void* d, const BufDesc* desc) {
  (void)d;
  MockBuf* b = (MockBuf*)calloc(1, sizeof(MockBuf));
  b->size = (size_t)desc->size;
  b->data = (uint8_t*)calloc(1, b->size > 0 ? b->size : 4);
  return b;
}
void wgpuQueueWriteBuffer(void* q, void* buf, uint64_t off, const void* data, size_t sz) {
  (void)q;
  MockBuf* b = (MockBuf*)buf;
  memcpy(b->data + off, data, sz);
}
void* wgpuDeviceCreateBindGroup(void* d, const BgDesc* desc) {
  (void)d;
  MockBg* bg = (MockBg*)calloc(1, sizeof(MockBg));
  bg->count = (uint32_t)desc->count;
  for (size_t i = 0; i < desc->count && i < 8; i++) {
    bg->b[desc->entries[i].binding] = (MockBuf*)desc->entries[i].buffer;
  }
  return bg;
}
void* wgpuDeviceCreateCommandEncoder(void* d, const void* desc) {
  (void)d; (void)desc;
  return calloc(1, sizeof(MockEnc));
}
void* wgpuCommandEncoderBeginComputePass(void* enc, const void* desc) { (void)desc; return enc; }
void wgpuComputePassEncoderSetPipeline(void* pass, void* pipe) { (void)pass; (void)pipe; }
void wgpuComputePassEncoderSetBindGroup(void* pass, uint32_t idx, void* bg, size_t n, const uint32_t* o) {
  (void)idx; (void)n; (void)o;
  ((MockEnc*)pass)->bg = (MockBg*)bg;
}
void wgpuComputePassEncoderDispatchWorkgroups(void* pass, uint32_t x, uint32_t y, uint32_t z) {
  MockEnc* e = (MockEnc*)pass;
  e->dx = x; e->dy = y; e->dz = z;
}
void wgpuComputePassEncoderEnd(void* pass) { (void)pass; }
void wgpuCommandEncoderCopyBufferToBuffer(void* enc, void* src, uint64_t so, void* dst, uint64_t doff, uint64_t sz) {
  (void)so; (void)doff;
  MockEnc* e = (MockEnc*)enc;
  if (e->ncopies < 8) {
    e->copy_src[e->ncopies] = (MockBuf*)src;
    e->copy_dst[e->ncopies] = (MockBuf*)dst;
    e->copy_sz[e->ncopies] = (size_t)sz;
    e->ncopies++;
  }
}
void* wgpuCommandEncoderFinish(void* enc, const void* desc) { (void)desc; return enc; }
void wgpuQueueSubmit(void* q, size_t n, void* const* cmds) {
  (void)q;
  for (size_t c = 0; c < n; c++) {
    MockEnc* e = (MockEnc*)cmds[c];
    if (e && e->bg && e->bg->b[0] && e->bg->b[1] && e->bg->b[2] && e->bg->b[3]) {
      float* x = (float*)e->bg->b[0]->data;
      float* y = (float*)e->bg->b[1]->data;
      float* out = (float*)e->bg->b[2]->data;
      float a = 0.0f;
      memcpy(&a, e->bg->b[3]->data, sizeof(float));
      size_t count = e->bg->b[2]->size / sizeof(float);
      for (size_t i = 0; i < count; i++) out[i] = a * x[i] + y[i];
      const char* tf = getenv("VERIN_MOCK_TRACE");
      if (tf) {
        FILE* f = fopen(tf, "w");
        if (f) {
          fprintf(f, "wg=%u,%u,%u|has_compute=%d|count=%zu\\n",
            e->dx, e->dy, e->dz,
            strstr(g_last_wgsl, "@compute @workgroup_size(64, 1, 1)") != NULL ? 1 : 0,
            count);
          fclose(f);
        }
      }
    }
    for (int k = 0; k < e->ncopies; k++) {
      memcpy(e->copy_dst[k]->data, e->copy_src[k]->data, e->copy_sz[k]);
    }
  }
}
void wgpuBufferMapAsync(void* b, uint32_t m, size_t o, size_t s, void (*cb)(uint32_t, void*), void* ud) {
  (void)b; (void)m; (void)o; (void)s; cb(0, ud);
}
uint32_t wgpuDevicePoll(void* d, uint32_t w, const void* s) { (void)d; (void)w; (void)s; return 1; }
const void* wgpuBufferGetConstMappedRange(void* b, size_t o, size_t s) { (void)s; return ((MockBuf*)b)->data + o; }
void wgpuBufferUnmap(void* b) { (void)b; }
void wgpuBufferRelease(void* b) { MockBuf* mb = (MockBuf*)b; if (mb) { free(mb->data); free(mb); } }
void wgpuBindGroupRelease(void* bg) { free(bg); }
void wgpuCommandEncoderRelease(void* enc) { free(enc); }
`,
        "utf8",
      );
      execFileSync("clang", ["-O2", "-shared", "-fPIC", mockC, "-o", mockSo], { stdio: "pipe" });

      const gpuOut = execFileSync(exe, {
        encoding: "utf8",
        env: { ...process.env, VERIN_WGPU_LIB: mockSo, VERIN_GPU_FORCE: "1", VERIN_MOCK_TRACE: traceFile },
      }).trim();
      assert.equal(gpuOut, "webgpu|24640");
      const trace = readFileSync(traceFile, "utf8").trim();
      assert.equal(trace, "wg=2,1,1|has_compute=1|count=128");

      // 2c. Also verify CLI `verin compile --target native --gpu webgpu` works cleanly
      const cliOut = join(dir, "cli_saxpy");
      const srcFile = join(dir, "saxpy.verin");
      writeFileSync(srcFile, src, "utf8");
      const cliMsg = execFileSync(
        process.execPath,
        [join(ROOT, "src/cli.ts"), "compile", srcFile, "--target", "native", "--gpu", "webgpu", "-o", cliOut],
        { cwd: ROOT, encoding: "utf8" },
      );
      assert.ok(cliMsg.includes("gpu=webgpu"), `Expected gpu=webgpu in CLI output, got: ${cliMsg}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
