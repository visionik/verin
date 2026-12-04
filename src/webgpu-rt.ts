/**
 * Verin WebGPU Compute Runtime (Phase 1: Browser `navigator.gpu` + Pluggable Mock/Host GPU)
 *
 * Zero-dependency W3C WebGPU compute dispatcher that executes verified Verin
 * `GpuKernelDescriptor` shaders on real GPU hardware (Metal, Vulkan, DX12 via
 * browser WebGPU) and transparently falls back to CPU/WASM when unavailable.
 */

import type { GpuKernelDescriptor, WgslScalarType } from "./gpu.ts";

// Standard WebGPU BufferUsage & MapMode bitmasks (W3C WebGPU 1.0)
export const GPU_BUF_USAGE = {
  MAP_READ: 0x0001,
  MAP_WRITE: 0x0002,
  COPY_SRC: 0x0004,
  COPY_DST: 0x0008,
  UNIFORM: 0x0040,
  STORAGE: 0x0080,
} as const;

export const GPU_MAP_MODE = {
  READ: 0x0001,
  WRITE: 0x0002,
} as const;

export interface WebGpuBufferLike {
  size: number;
  mapAsync(mode: number, offset?: number, size?: number): Promise<void>;
  getMappedRange(offset?: number, size?: number): ArrayBuffer;
  unmap(): void;
  destroy(): void;
}

export interface WebGpuComputePassLike {
  setPipeline(pipeline: unknown): void;
  setBindGroup(index: number, bindGroup: unknown): void;
  dispatchWorkgroups(x: number, y?: number, z?: number): void;
  end(): void;
}

export interface WebGpuCommandEncoderLike {
  beginComputePass(): WebGpuComputePassLike;
  copyBufferToBuffer(
    src: WebGpuBufferLike,
    srcOffset: number,
    dst: WebGpuBufferLike,
    dstOffset: number,
    size: number,
  ): void;
  finish(): unknown;
}

export interface WebGpuComputePipelineLike {
  getBindGroupLayout(index: number): unknown;
}

export interface WebGpuDeviceLike {
  createShaderModule(desc: { code: string; label?: string }): unknown;
  createComputePipeline(desc: {
    label?: string;
    layout: "auto" | unknown;
    compute: { module: unknown; entryPoint: string };
  }): WebGpuComputePipelineLike;
  createBuffer(desc: { label?: string; size: number; usage: number; mappedAtCreation?: boolean }): WebGpuBufferLike;
  createBindGroup(desc: {
    label?: string;
    layout: unknown;
    entries: Array<{ binding: number; resource: { buffer: WebGpuBufferLike } }>;
  }): unknown;
  createCommandEncoder(desc?: { label?: string }): WebGpuCommandEncoderLike;
  queue: {
    writeBuffer(
      buffer: WebGpuBufferLike,
      bufferOffset: number,
      data: ArrayBuffer | ArrayBufferView,
      dataOffset?: number,
      size?: number,
    ): void;
    submit(commandBuffers: unknown[]): void;
  };
}

export interface WebGpuAdapterLike {
  info?: { vendor?: string; architecture?: string; device?: string; description?: string };
  requestDevice(desc?: unknown): Promise<WebGpuDeviceLike | null>;
}

export interface WebGpuLike {
  requestAdapter(opts?: { powerPreference?: "low-power" | "high-performance" }): Promise<WebGpuAdapterLike | null>;
}

export type TypedNumericArray = Float32Array | Int32Array | Uint32Array;

export interface WebGpuDispatchResult {
  ok: boolean;
  backend: "webgpu" | "cpu-fallback";
  kernel: string;
  workgroups: [number, number, number];
  elapsedMs: number;
  adapter?: string;
}

export interface WebGpuBatchStep {
  desc: GpuKernelDescriptor;
  grid: number | [number, number?, number?];
  args: unknown[];
}

function normalizeGrid(grid: number | [number, number?, number?]): [number, number, number] {
  if (typeof grid === "number") return [Math.max(1, Math.trunc(grid)), 1, 1];
  return [
    Math.max(1, Math.trunc(grid[0] ?? 1)),
    Math.max(1, Math.trunc(grid[1] ?? 1)),
    Math.max(1, Math.trunc(grid[2] ?? 1)),
  ];
}

function toTypedArray(val: unknown, elemType: WgslScalarType): { view: TypedNumericArray; writeBack?: (src: TypedNumericArray) => void } {
  if (elemType === "f32") {
    if (val instanceof Float32Array) return { view: val };
    if (Array.isArray(val)) {
      const f = Float32Array.from(val as number[]);
      return {
        view: f,
        writeBack: (src) => {
          for (let i = 0; i < Math.min(val.length, src.length); i++) val[i] = src[i];
        },
      };
    }
    if (ArrayBuffer.isView(val)) {
      const f = Float32Array.from(val as any);
      return {
        view: f,
        writeBack: (src) => {
          for (let i = 0; i < Math.min((val as any).length, src.length); i++) (val as any)[i] = src[i];
        },
      };
    }
  } else if (elemType === "i32") {
    if (val instanceof Int32Array) return { view: val };
    if (Array.isArray(val)) {
      const a = Int32Array.from(val as number[]);
      return {
        view: a,
        writeBack: (src) => {
          for (let i = 0; i < Math.min(val.length, src.length); i++) val[i] = src[i];
        },
      };
    }
    if (ArrayBuffer.isView(val)) {
      const a = Int32Array.from(val as any);
      return {
        view: a,
        writeBack: (src) => {
          for (let i = 0; i < Math.min((val as any).length, src.length); i++) (val as any)[i] = src[i];
        },
      };
    }
  } else {
    if (val instanceof Uint32Array) return { view: val };
    if (Array.isArray(val)) {
      const u = Uint32Array.from(val as number[]);
      return {
        view: u,
        writeBack: (src) => {
          for (let i = 0; i < Math.min(val.length, src.length); i++) val[i] = src[i];
        },
      };
    }
    if (ArrayBuffer.isView(val)) {
      const u = Uint32Array.from(val as any);
      return {
        view: u,
        writeBack: (src) => {
          for (let i = 0; i < Math.min((val as any).length, src.length); i++) (val as any)[i] = src[i];
        },
      };
    }
  }
  throw new Error(`Expected typed array or numeric array for WebGPU ${elemType} storage buffer`);
}

function typedArrayFromBytes(buf: ArrayBuffer, elemType: WgslScalarType, byteLen: number): TypedNumericArray {
  const slice = buf.slice(0, byteLen);
  if (elemType === "f32") return new Float32Array(slice);
  if (elemType === "i32") return new Int32Array(slice);
  return new Uint32Array(slice);
}

export function packKernelUniforms(desc: GpuKernelDescriptor, args: unknown[]): ArrayBuffer | null {
  if (!desc.uniforms) return null;
  const ab = new ArrayBuffer(desc.uniforms.byteLength);
  const dv = new DataView(ab);
  for (const f of desc.uniforms.fields) {
    const v = args[f.paramIndex];
    if (f.isBool) {
      dv.setUint32(f.offset, v ? 1 : 0, true);
    } else if (f.wgslType === "f32") {
      dv.setFloat32(f.offset, Number(v ?? 0), true);
    } else if (f.wgslType === "i32") {
      dv.setInt32(f.offset, Math.trunc(Number(v ?? 0)), true);
    } else {
      dv.setUint32(f.offset, Math.trunc(Number(v ?? 0)) >>> 0, true);
    }
  }
  return ab;
}

export class WebGpuRuntime {
  private device: WebGpuDeviceLike | null = null;
  private adapterName = "unavailable";
  private pipelines = new Map<string, WebGpuComputePipelineLike>();
  private initAttempted = false;

  async init(gpuOverride?: WebGpuLike | null): Promise<boolean> {
    if (this.device) return true;
    this.initAttempted = true;
    const gpu: WebGpuLike | undefined | null =
      gpuOverride !== undefined ? gpuOverride : ((globalThis as any).navigator?.gpu as WebGpuLike | undefined);
    if (!gpu || typeof gpu.requestAdapter !== "function") {
      this.adapterName = "unavailable";
      return false;
    }
    const adapter = await gpu.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) {
      this.adapterName = "no-adapter";
      return false;
    }
    const device = await adapter.requestDevice();
    if (!device) {
      this.adapterName = "no-device";
      return false;
    }
    this.device = device;
    const info = adapter.info;
    this.adapterName =
      info?.description ||
      [info?.vendor, info?.architecture, info?.device].filter(Boolean).join(" ") ||
      "WebGPU Hardware Adapter";
    return true;
  }

  isAvailable(): boolean {
    return this.device !== null;
  }

  getStatus(): { available: boolean; initialized: boolean; adapter: string } {
    return {
      available: this.device !== null,
      initialized: this.initAttempted,
      adapter: this.adapterName,
    };
  }

  getPipeline(desc: GpuKernelDescriptor): WebGpuComputePipelineLike {
    if (!this.device) throw new Error("WebGpuRuntime is not initialized");
    const key = `${desc.name}::${desc.wgsl}`;
    let pipe = this.pipelines.get(key);
    if (!pipe) {
      const module = this.device.createShaderModule({ label: `verin_${desc.name}`, code: desc.wgsl });
      pipe = this.device.createComputePipeline({
        label: `verin_pipe_${desc.name}`,
        layout: "auto",
        compute: { module, entryPoint: desc.entryPoint },
      });
      this.pipelines.set(key, pipe);
    }
    return pipe;
  }

  async dispatchKernel(
    desc: GpuKernelDescriptor,
    grid: number | [number, number?, number?],
    args: unknown[],
  ): Promise<WebGpuDispatchResult> {
    return this.runBatch([{ desc, grid, args }]);
  }

  /**
   * Executes one or more kernel dispatches inside a single GPUCommandEncoder,
   * keeping shared JS buffer references resident on GPU memory across steps.
   */
  async runBatch(steps: WebGpuBatchStep[]): Promise<WebGpuDispatchResult> {
    if (!this.device) {
      throw new Error("WebGpuRuntime not initialized; call init() first");
    }
    if (steps.length === 0) {
      return { ok: true, backend: "webgpu", kernel: "", workgroups: [0, 0, 0], elapsedMs: 0, adapter: this.adapterName };
    }
    const dev = this.device;
    const t0 = performance.now();

    interface ResidentBuf {
      gpuBuf: WebGpuBufferLike;
      view: TypedNumericArray;
      elemType: WgslScalarType;
      byteLen: number;
      written: boolean;
      writeBack?: (src: TypedNumericArray) => void;
    }

    const residentByKey = new Map<object, ResidentBuf>();
    const tempBuffers: WebGpuBufferLike[] = [];
    const encoder = dev.createCommandEncoder({ label: "verin_gpu_batch" });

    let lastKernel = "";
    let lastWorkgroups: [number, number, number] = [1, 1, 1];

    try {
      for (const step of steps) {
        const { desc, args } = step;
        const [gx, gy, gz] = normalizeGrid(step.grid);
        const [tx, ty, tz] = desc.workgroupSize;
        const wx = Math.ceil(gx / tx);
        const wy = Math.ceil(gy / ty);
        const wz = Math.ceil(gz / tz);
        lastKernel = desc.name;
        lastWorkgroups = [wx, wy, wz];

        const pipeline = this.getPipeline(desc);
        const entries: Array<{ binding: number; resource: { buffer: WebGpuBufferLike } }> = [];

        for (const b of desc.bindings) {
          const rawArg = args[b.paramIndex];
          const hostObj = b.soaField ? (rawArg as Record<string, unknown>)?.[b.soaField] : rawArg;
          if (!hostObj || typeof hostObj !== "object") {
            throw new Error(`Missing GPU buffer argument '${b.paramName}${b.soaField ? "." + b.soaField : ""}' for kernel '${desc.name}'`);
          }
          let res = residentByKey.get(hostObj);
          if (!res) {
            const { view, writeBack } = toTypedArray(hostObj, b.elemType);
            const byteLen = Math.max(4, view.byteLength);
            const paddedSize = Math.ceil(byteLen / 4) * 4;
            const gpuBuf = dev.createBuffer({
              label: `verin_buf_${b.paramName}${b.soaField ? "_" + b.soaField : ""}`,
              size: paddedSize,
              usage: GPU_BUF_USAGE.STORAGE | GPU_BUF_USAGE.COPY_DST | GPU_BUF_USAGE.COPY_SRC,
            });
            dev.queue.writeBuffer(gpuBuf, 0, view.buffer, view.byteOffset, view.byteLength);
            res = {
              gpuBuf,
              view,
              elemType: b.elemType,
              byteLen: view.byteLength,
              written: b.access === "read_write",
              writeBack,
            };
            residentByKey.set(hostObj, res);
            tempBuffers.push(gpuBuf);
          } else if (b.access === "read_write") {
            res.written = true;
          }
          entries.push({ binding: b.binding, resource: { buffer: res.gpuBuf } });
        }

        const uniformBytes = packKernelUniforms(desc, args);
        if (desc.uniforms && uniformBytes) {
          const uBuf = dev.createBuffer({
            label: `verin_uniform_${desc.name}`,
            size: desc.uniforms.byteLength,
            usage: GPU_BUF_USAGE.UNIFORM | GPU_BUF_USAGE.COPY_DST,
          });
          dev.queue.writeBuffer(uBuf, 0, uniformBytes);
          tempBuffers.push(uBuf);
          entries.push({ binding: desc.uniforms.binding, resource: { buffer: uBuf } });
        }

        const bindGroup = dev.createBindGroup({
          label: `verin_bg_${desc.name}`,
          layout: pipeline.getBindGroupLayout(0),
          entries,
        });

        const pass = encoder.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, bindGroup);
        pass.dispatchWorkgroups(wx, wy, wz);
        pass.end();
      }

      // Copy modified storage buffers to MAP_READ staging buffers
      const readbacks: Array<{ res: ResidentBuf; staging: WebGpuBufferLike }> = [];
      for (const res of residentByKey.values()) {
        if (!res.written) continue;
        const staging = dev.createBuffer({
          label: "verin_readback_staging",
          size: res.gpuBuf.size,
          usage: GPU_BUF_USAGE.COPY_DST | GPU_BUF_USAGE.MAP_READ,
        });
        tempBuffers.push(staging);
        encoder.copyBufferToBuffer(res.gpuBuf, 0, staging, 0, res.gpuBuf.size);
        readbacks.push({ res, staging });
      }

      dev.queue.submit([encoder.finish()]);

      for (const rb of readbacks) {
        await rb.staging.mapAsync(GPU_MAP_MODE.READ);
        const mapped = rb.staging.getMappedRange(0, rb.res.byteLen);
        const outView = typedArrayFromBytes(mapped, rb.res.elemType, rb.res.byteLen);
        if (rb.res.writeBack) {
          rb.res.writeBack(outView);
        } else {
          (rb.res.view as any).set(outView);
        }
        rb.staging.unmap();
      }

      return {
        ok: true,
        backend: "webgpu",
        kernel: lastKernel,
        workgroups: lastWorkgroups,
        elapsedMs: performance.now() - t0,
        adapter: this.adapterName,
      };
    } finally {
      for (const buf of tempBuffers) {
        try {
          buf.destroy();
        } catch {
          // ignore cleanup errors on mock devices
        }
      }
    }
  }

  async dispatchWithFallback(
    desc: GpuKernelDescriptor,
    grid: number | [number, number?, number?],
    args: unknown[],
    cpuFallback: () => void,
    opts: { forceGpu?: boolean } = {},
  ): Promise<WebGpuDispatchResult> {
    const [gx, gy, gz] = normalizeGrid(grid);
    const total = gx * gy * gz;
    const aboveThreshold = opts.forceGpu || total >= desc.gpuThreshold;
    if (this.device && aboveThreshold) {
      return this.dispatchKernel(desc, [gx, gy, gz], args);
    }
    const t0 = performance.now();
    cpuFallback();
    const [tx, ty, tz] = desc.workgroupSize;
    return {
      ok: true,
      backend: "cpu-fallback",
      kernel: desc.name,
      workgroups: [Math.ceil(gx / tx), Math.ceil(gy / ty), Math.ceil(gz / tz)],
      elapsedMs: performance.now() - t0,
      adapter: this.adapterName,
    };
  }
}

let sharedRuntime: WebGpuRuntime | null = null;

export function getSharedWebGpuRuntime(): WebGpuRuntime {
  if (!sharedRuntime) sharedRuntime = new WebGpuRuntime();
  return sharedRuntime;
}
