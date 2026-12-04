/*
 * Verin Native WebGPU Backend (runtime/verin_gpu_webgpu.c)
 *
 * Implements `runtime/verin_gpu.h` on top of the standard `webgpu.h` C ABI
 * (`wgpu-native` / Google Dawn) loaded dynamically at runtime via `dlopen`
 * (or `VERIN_WGPU_LIB` env var). Zero link-time dependency on libwgpu_native:
 * if no WebGPU library or hardware GPU adapter is available, every call
 * cleanly returns 0 so the compiled Verin binary executes its deterministic
 * CPU fallback without crashing.
 */
#include "verin_gpu.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#if defined(_WIN32)
#include <windows.h>
typedef HMODULE VerinDynLib;
static VerinDynLib verin_dlopen(const char* name) { return LoadLibraryA(name); }
static void* verin_dlsym(VerinDynLib lib, const char* sym) { return (void*)GetProcAddress(lib, sym); }
static void verin_dlclose(VerinDynLib lib) { if (lib) FreeLibrary(lib); }
#else
#include <dlfcn.h>
typedef void* VerinDynLib;
static VerinDynLib verin_dlopen(const char* name) { return dlopen(name, RTLD_LAZY | RTLD_LOCAL); }
static void* verin_dlsym(VerinDynLib lib, const char* sym) { return dlsym(lib, sym); }
static void verin_dlclose(VerinDynLib lib) { if (lib) dlclose(lib); }
#endif

/* ============================================================================
 * Minimal Standard webgpu.h C ABI Subset (compatible with wgpu-native & Dawn)
 * ============================================================================ */

typedef struct WGPUInstanceImpl*            WGPUInstance;
typedef struct WGPUAdapterImpl*             WGPUAdapter;
typedef struct WGPUDeviceImpl*              WGPUDevice;
typedef struct WGPUQueueImpl*               WGPUQueue;
typedef struct WGPUShaderModuleImpl*        WGPUShaderModule;
typedef struct WGPUComputePipelineImpl*     WGPUComputePipeline;
typedef struct WGPUBindGroupLayoutImpl*     WGPUBindGroupLayout;
typedef struct WGPUBindGroupImpl*           WGPUBindGroup;
typedef struct WGPUBufferImpl*              WGPUBuffer;
typedef struct WGPUCommandEncoderImpl*      WGPUCommandEncoder;
typedef struct WGPUComputePassEncoderImpl*  WGPUComputePassEncoder;
typedef struct WGPUCommandBufferImpl*       WGPUCommandBuffer;

typedef uint32_t WGPUBool;
typedef uint32_t WGPUFlags;

typedef enum WGPUSType {
  WGPUSType_ShaderModuleWGSLDescriptor = 0x00000006
} WGPUSType;

typedef struct WGPUChainedStruct {
  const struct WGPUChainedStruct* next;
  uint32_t sType;
} WGPUChainedStruct;

typedef struct WGPUShaderModuleWGSLDescriptor {
  WGPUChainedStruct chain;
  const char* code;
} WGPUShaderModuleWGSLDescriptor;

typedef struct WGPUShaderModuleDescriptor {
  const WGPUChainedStruct* nextInChain;
  const char* label;
} WGPUShaderModuleDescriptor;

typedef struct WGPUProgrammableStageDescriptor {
  const WGPUChainedStruct* nextInChain;
  WGPUShaderModule module;
  const char* entryPoint;
  size_t constantCount;
  const void* constants;
} WGPUProgrammableStageDescriptor;

typedef struct WGPUComputePipelineDescriptor {
  const WGPUChainedStruct* nextInChain;
  const char* label;
  void* layout; /* NULL = auto */
  WGPUProgrammableStageDescriptor compute;
} WGPUComputePipelineDescriptor;

typedef struct WGPUBufferDescriptor {
  const WGPUChainedStruct* nextInChain;
  const char* label;
  WGPUFlags usage;
  uint64_t size;
  WGPUBool mappedAtCreation;
} WGPUBufferDescriptor;

typedef struct WGPUBindGroupEntry {
  const WGPUChainedStruct* nextInChain;
  uint32_t binding;
  WGPUBuffer buffer;
  uint64_t offset;
  uint64_t size;
  void* sampler;
  void* textureView;
} WGPUBindGroupEntry;

typedef struct WGPUBindGroupDescriptor {
  const WGPUChainedStruct* nextInChain;
  const char* label;
  WGPUBindGroupLayout layout;
  size_t entryCount;
  const WGPUBindGroupEntry* entries;
} WGPUBindGroupDescriptor;

typedef struct WGPUCommandEncoderDescriptor {
  const WGPUChainedStruct* nextInChain;
  const char* label;
} WGPUCommandEncoderDescriptor;

typedef struct WGPUComputePassDescriptor {
  const WGPUChainedStruct* nextInChain;
  const char* label;
  const void* timestampWrites;
} WGPUComputePassDescriptor;

typedef struct WGPUCommandBufferDescriptor {
  const WGPUChainedStruct* nextInChain;
  const char* label;
} WGPUCommandBufferDescriptor;

typedef struct WGPUInstanceDescriptor {
  const WGPUChainedStruct* nextInChain;
} WGPUInstanceDescriptor;

typedef struct WGPURequestAdapterOptions {
  const WGPUChainedStruct* nextInChain;
  void* compatibleSurface;
  uint32_t powerPreference; /* 2 = HighPerformance */
  uint32_t backendType;
  WGPUBool forceFallbackAdapter;
} WGPURequestAdapterOptions;

typedef void (*WGPURequestAdapterCallback)(uint32_t status, WGPUAdapter adapter, const char* msg, void* userdata);
typedef void (*WGPURequestDeviceCallback)(uint32_t status, WGPUDevice device, const char* msg, void* userdata);
typedef void (*WGPUBufferMapCallback)(uint32_t status, void* userdata);

enum {
  VERIN_WGPU_BUF_MAP_READ  = 0x0001u,
  VERIN_WGPU_BUF_COPY_SRC  = 0x0004u,
  VERIN_WGPU_BUF_COPY_DST  = 0x0008u,
  VERIN_WGPU_BUF_UNIFORM   = 0x0040u,
  VERIN_WGPU_BUF_STORAGE   = 0x0080u,
  VERIN_WGPU_MAP_READ      = 0x0001u
};

/* Dynamic webgpu.h function table */
typedef struct WgpuApi {
  WGPUInstance (*createInstance)(const WGPUInstanceDescriptor*);
  void (*instanceRequestAdapter)(WGPUInstance, const WGPURequestAdapterOptions*, WGPURequestAdapterCallback, void*);
  void (*adapterRequestDevice)(WGPUAdapter, const void*, WGPURequestDeviceCallback, void*);
  WGPUQueue (*deviceGetQueue)(WGPUDevice);
  WGPUShaderModule (*deviceCreateShaderModule)(WGPUDevice, const WGPUShaderModuleDescriptor*);
  WGPUComputePipeline (*deviceCreateComputePipeline)(WGPUDevice, const WGPUComputePipelineDescriptor*);
  WGPUBindGroupLayout (*computePipelineGetBindGroupLayout)(WGPUComputePipeline, uint32_t);
  WGPUBuffer (*deviceCreateBuffer)(WGPUDevice, const WGPUBufferDescriptor*);
  void (*queueWriteBuffer)(WGPUQueue, WGPUBuffer, uint64_t, const void*, size_t);
  WGPUBindGroup (*deviceCreateBindGroup)(WGPUDevice, const WGPUBindGroupDescriptor*);
  WGPUCommandEncoder (*deviceCreateCommandEncoder)(WGPUDevice, const WGPUCommandEncoderDescriptor*);
  WGPUComputePassEncoder (*commandEncoderBeginComputePass)(WGPUCommandEncoder, const WGPUComputePassDescriptor*);
  void (*computePassSetPipeline)(WGPUComputePassEncoder, WGPUComputePipeline);
  void (*computePassSetBindGroup)(WGPUComputePassEncoder, uint32_t, WGPUBindGroup, size_t, const uint32_t*);
  void (*computePassDispatchWorkgroups)(WGPUComputePassEncoder, uint32_t, uint32_t, uint32_t);
  void (*computePassEnd)(WGPUComputePassEncoder);
  void (*commandEncoderCopyBufferToBuffer)(WGPUCommandEncoder, WGPUBuffer, uint64_t, WGPUBuffer, uint64_t, uint64_t);
  WGPUCommandBuffer (*commandEncoderFinish)(WGPUCommandEncoder, const WGPUCommandBufferDescriptor*);
  void (*queueSubmit)(WGPUQueue, size_t, const WGPUCommandBuffer*);
  void (*bufferMapAsync)(WGPUBuffer, WGPUFlags, size_t, size_t, WGPUBufferMapCallback, void*);
  WGPUBool (*devicePoll)(WGPUDevice, WGPUBool, const void*);
  const void* (*bufferGetConstMappedRange)(WGPUBuffer, size_t, size_t);
  void (*bufferUnmap)(WGPUBuffer);
  void (*bufferRelease)(WGPUBuffer);
  void (*bindGroupRelease)(WGPUBindGroup);
  void (*bindGroupLayoutRelease)(WGPUBindGroupLayout);
  void (*commandEncoderRelease)(WGPUCommandEncoder);
  void (*computePassRelease)(WGPUComputePassEncoder);
  void (*commandBufferRelease)(WGPUCommandBuffer);
  void (*shaderModuleRelease)(WGPUShaderModule);
  void (*computePipelineRelease)(WGPUComputePipeline);
  void (*deviceRelease)(WGPUDevice);
  void (*adapterRelease)(WGPUAdapter);
  void (*instanceRelease)(WGPUInstance);
} WgpuApi;

#define VERIN_MAX_CACHED_PIPELINES 128

static struct {
  int init_attempted;
  int ready;
  VerinDynLib lib;
  WgpuApi api;
  WGPUInstance instance;
  WGPUAdapter adapter;
  WGPUDevice device;
  WGPUQueue queue;
  WGPUComputePipeline pipelines[VERIN_MAX_CACHED_PIPELINES];
} g_wgpu;

static void on_adapter_ready(uint32_t status, WGPUAdapter adapter, const char* msg, void* userdata) {
  (void)msg;
  if (status == 0 && adapter) {
    *(WGPUAdapter*)userdata = adapter;
  }
}

static void on_device_ready(uint32_t status, WGPUDevice device, const char* msg, void* userdata) {
  (void)msg;
  if (status == 0 && device) {
    *(WGPUDevice*)userdata = device;
  }
}

typedef struct MapState {
  int done;
  uint32_t status;
} MapState;

static void on_buffer_mapped(uint32_t status, void* userdata) {
  MapState* ms = (MapState*)userdata;
  ms->status = status;
  ms->done = 1;
}

static int load_wgpu_symbols(VerinDynLib lib, WgpuApi* api) {
#define LOAD_REQ(field, sym)                                 \
  do {                                                       \
    *(void**)(&api->field) = verin_dlsym(lib, sym);          \
    if (!api->field) return 0;                               \
  } while (0)
#define LOAD_OPT(field, sym)                                 \
  do {                                                       \
    *(void**)(&api->field) = verin_dlsym(lib, sym);          \
  } while (0)

  LOAD_REQ(createInstance, "wgpuCreateInstance");
  LOAD_REQ(instanceRequestAdapter, "wgpuInstanceRequestAdapter");
  LOAD_REQ(adapterRequestDevice, "wgpuAdapterRequestDevice");
  LOAD_REQ(deviceGetQueue, "wgpuDeviceGetQueue");
  LOAD_REQ(deviceCreateShaderModule, "wgpuDeviceCreateShaderModule");
  LOAD_REQ(deviceCreateComputePipeline, "wgpuDeviceCreateComputePipeline");
  LOAD_REQ(computePipelineGetBindGroupLayout, "wgpuComputePipelineGetBindGroupLayout");
  LOAD_REQ(deviceCreateBuffer, "wgpuDeviceCreateBuffer");
  LOAD_REQ(queueWriteBuffer, "wgpuQueueWriteBuffer");
  LOAD_REQ(deviceCreateBindGroup, "wgpuDeviceCreateBindGroup");
  LOAD_REQ(deviceCreateCommandEncoder, "wgpuDeviceCreateCommandEncoder");
  LOAD_REQ(commandEncoderBeginComputePass, "wgpuCommandEncoderBeginComputePass");
  LOAD_REQ(computePassSetPipeline, "wgpuComputePassEncoderSetPipeline");
  LOAD_REQ(computePassSetBindGroup, "wgpuComputePassEncoderSetBindGroup");
  LOAD_REQ(computePassDispatchWorkgroups, "wgpuComputePassEncoderDispatchWorkgroups");
  LOAD_REQ(computePassEnd, "wgpuComputePassEncoderEnd");
  LOAD_REQ(commandEncoderCopyBufferToBuffer, "wgpuCommandEncoderCopyBufferToBuffer");
  LOAD_REQ(commandEncoderFinish, "wgpuCommandEncoderFinish");
  LOAD_REQ(queueSubmit, "wgpuQueueSubmit");
  LOAD_REQ(bufferMapAsync, "wgpuBufferMapAsync");
  LOAD_REQ(bufferGetConstMappedRange, "wgpuBufferGetConstMappedRange");
  LOAD_REQ(bufferUnmap, "wgpuBufferUnmap");

  LOAD_OPT(devicePoll, "wgpuDevicePoll");
  LOAD_OPT(bufferRelease, "wgpuBufferRelease");
  LOAD_OPT(bindGroupRelease, "wgpuBindGroupRelease");
  LOAD_OPT(bindGroupLayoutRelease, "wgpuBindGroupLayoutRelease");
  LOAD_OPT(commandEncoderRelease, "wgpuCommandEncoderRelease");
  LOAD_OPT(computePassRelease, "wgpuComputePassEncoderRelease");
  LOAD_OPT(commandBufferRelease, "wgpuCommandBufferRelease");
  LOAD_OPT(shaderModuleRelease, "wgpuShaderModuleRelease");
  LOAD_OPT(computePipelineRelease, "wgpuComputePipelineRelease");
  LOAD_OPT(deviceRelease, "wgpuDeviceRelease");
  LOAD_OPT(adapterRelease, "wgpuAdapterRelease");
  LOAD_OPT(instanceRelease, "wgpuInstanceRelease");

#undef LOAD_REQ
#undef LOAD_OPT
  return 1;
}

int verin_gpu_init(void) {
  if (g_wgpu.init_attempted) return g_wgpu.ready;
  g_wgpu.init_attempted = 1;
  g_wgpu.ready = 0;

  const char* env_lib = getenv("VERIN_WGPU_LIB");
  const char* candidates[6];
  int ncand = 0;
  if (env_lib && env_lib[0]) candidates[ncand++] = env_lib;
#if defined(__APPLE__)
  candidates[ncand++] = "libwgpu_native.dylib";
  candidates[ncand++] = "/usr/local/lib/libwgpu_native.dylib";
  candidates[ncand++] = "/opt/homebrew/lib/libwgpu_native.dylib";
#elif defined(_WIN32)
  candidates[ncand++] = "wgpu_native.dll";
#else
  candidates[ncand++] = "libwgpu_native.so";
  candidates[ncand++] = "/usr/local/lib/libwgpu_native.so";
  candidates[ncand++] = "/usr/lib/libwgpu_native.so";
#endif

  VerinDynLib lib = NULL;
  for (int i = 0; i < ncand; i++) {
    lib = verin_dlopen(candidates[i]);
    if (lib) break;
  }
  if (!lib) return 0;

  if (!load_wgpu_symbols(lib, &g_wgpu.api)) {
    verin_dlclose(lib);
    return 0;
  }
  g_wgpu.lib = lib;

  WGPUInstanceDescriptor idesc = { 0 };
  g_wgpu.instance = g_wgpu.api.createInstance(&idesc);
  if (!g_wgpu.instance) return 0;

  WGPURequestAdapterOptions aopts = { 0 };
  aopts.powerPreference = 2; /* HighPerformance */
  g_wgpu.adapter = NULL;
  g_wgpu.api.instanceRequestAdapter(g_wgpu.instance, &aopts, on_adapter_ready, &g_wgpu.adapter);
  if (!g_wgpu.adapter) return 0;

  g_wgpu.device = NULL;
  g_wgpu.api.adapterRequestDevice(g_wgpu.adapter, NULL, on_device_ready, &g_wgpu.device);
  if (!g_wgpu.device) return 0;

  g_wgpu.queue = g_wgpu.api.deviceGetQueue(g_wgpu.device);
  if (!g_wgpu.queue) return 0;

  g_wgpu.ready = 1;
  return 1;
}

int verin_gpu_available(void) {
  if (!g_wgpu.init_attempted) verin_gpu_init();
  return g_wgpu.ready;
}

const char* verin_gpu_backend_name(void) {
  return verin_gpu_available() ? "webgpu" : "cpu-fallback";
}

void verin_gpu_shutdown(void) {
  if (!g_wgpu.init_attempted) return;
  for (int i = 0; i < VERIN_MAX_CACHED_PIPELINES; i++) {
    if (g_wgpu.pipelines[i] && g_wgpu.api.computePipelineRelease) {
      g_wgpu.api.computePipelineRelease(g_wgpu.pipelines[i]);
    }
    g_wgpu.pipelines[i] = NULL;
  }
  if (g_wgpu.device && g_wgpu.api.deviceRelease) g_wgpu.api.deviceRelease(g_wgpu.device);
  if (g_wgpu.adapter && g_wgpu.api.adapterRelease) g_wgpu.api.adapterRelease(g_wgpu.adapter);
  if (g_wgpu.instance && g_wgpu.api.instanceRelease) g_wgpu.api.instanceRelease(g_wgpu.instance);
  if (g_wgpu.lib) verin_dlclose(g_wgpu.lib);
  memset(&g_wgpu, 0, sizeof(g_wgpu));
}

int verin_gpu_dispatch(
  uint32_t kernel_id,
  const VerinGpuKernelDesc* desc,
  uint32_t grid_x,
  uint32_t grid_y,
  uint32_t grid_z,
  const VerinGpuBufArg* bufs,
  uint32_t num_bufs,
  const void* uniform_data,
  uint32_t uniform_bytes
) {
  if (!desc || !verin_gpu_available()) return 0;
  if (num_bufs != desc->num_bufs) return 0;

  WGPUComputePipeline pipe = NULL;
  if (kernel_id < VERIN_MAX_CACHED_PIPELINES) pipe = g_wgpu.pipelines[kernel_id];
  if (!pipe) {
    WGPUShaderModuleWGSLDescriptor wgsl_desc;
    memset(&wgsl_desc, 0, sizeof(wgsl_desc));
    wgsl_desc.chain.sType = WGPUSType_ShaderModuleWGSLDescriptor;
    wgsl_desc.code = desc->wgsl;

    WGPUShaderModuleDescriptor sm_desc;
    memset(&sm_desc, 0, sizeof(sm_desc));
    sm_desc.nextInChain = &wgsl_desc.chain;
    sm_desc.label = desc->name;

    WGPUShaderModule sm = g_wgpu.api.deviceCreateShaderModule(g_wgpu.device, &sm_desc);
    if (!sm) return 0;

    WGPUComputePipelineDescriptor cp_desc;
    memset(&cp_desc, 0, sizeof(cp_desc));
    cp_desc.label = desc->name;
    cp_desc.layout = NULL; /* auto */
    cp_desc.compute.module = sm;
    cp_desc.compute.entryPoint = desc->name;

    pipe = g_wgpu.api.deviceCreateComputePipeline(g_wgpu.device, &cp_desc);
    if (g_wgpu.api.shaderModuleRelease) g_wgpu.api.shaderModuleRelease(sm);
    if (!pipe) return 0;
    if (kernel_id < VERIN_MAX_CACHED_PIPELINES) g_wgpu.pipelines[kernel_id] = pipe;
  }

  uint32_t total_entries = num_bufs + (uniform_bytes > 0 ? 1u : 0u);
  WGPUBuffer* gpu_bufs = (WGPUBuffer*)calloc(num_bufs > 0 ? num_bufs : 1u, sizeof(WGPUBuffer));
  WGPUBuffer* stag_bufs = (WGPUBuffer*)calloc(num_bufs > 0 ? num_bufs : 1u, sizeof(WGPUBuffer));
  WGPUBindGroupEntry* entries = (WGPUBindGroupEntry*)calloc(total_entries > 0 ? total_entries : 1u, sizeof(WGPUBindGroupEntry));
  WGPUBuffer u_buf = NULL;
  WGPUBindGroupLayout bgl = NULL;
  WGPUBindGroup bg = NULL;
  WGPUCommandEncoder enc = NULL;
  WGPUComputePassEncoder pass = NULL;
  WGPUCommandBuffer cmd = NULL;
  int ok = 0;

  if (!gpu_bufs || !stag_bufs || !entries) goto cleanup;

  for (uint32_t i = 0; i < num_bufs; i++) {
    uint64_t sz = bufs[i].byte_len > 0 ? ((bufs[i].byte_len + 3u) & ~(size_t)3u) : 4u;
    WGPUBufferDescriptor bd;
    memset(&bd, 0, sizeof(bd));
    bd.size = sz;
    bd.usage = VERIN_WGPU_BUF_STORAGE | VERIN_WGPU_BUF_COPY_DST | (bufs[i].is_write ? VERIN_WGPU_BUF_COPY_SRC : 0u);
    gpu_bufs[i] = g_wgpu.api.deviceCreateBuffer(g_wgpu.device, &bd);
    if (!gpu_bufs[i]) goto cleanup;
    if (bufs[i].data && bufs[i].byte_len > 0) {
      g_wgpu.api.queueWriteBuffer(g_wgpu.queue, gpu_bufs[i], 0, bufs[i].data, bufs[i].byte_len);
    }
    entries[i].binding = desc->bufs[i].binding;
    entries[i].buffer = gpu_bufs[i];
    entries[i].offset = 0;
    entries[i].size = sz;

    if (bufs[i].is_write) {
      WGPUBufferDescriptor sd;
      memset(&sd, 0, sizeof(sd));
      sd.size = sz;
      sd.usage = VERIN_WGPU_BUF_COPY_DST | VERIN_WGPU_BUF_MAP_READ;
      stag_bufs[i] = g_wgpu.api.deviceCreateBuffer(g_wgpu.device, &sd);
      if (!stag_bufs[i]) goto cleanup;
    }
  }

  if (uniform_bytes > 0 && uniform_data) {
    WGPUBufferDescriptor ubd;
    memset(&ubd, 0, sizeof(ubd));
    ubd.size = uniform_bytes;
    ubd.usage = VERIN_WGPU_BUF_UNIFORM | VERIN_WGPU_BUF_COPY_DST;
    u_buf = g_wgpu.api.deviceCreateBuffer(g_wgpu.device, &ubd);
    if (!u_buf) goto cleanup;
    g_wgpu.api.queueWriteBuffer(g_wgpu.queue, u_buf, 0, uniform_data, uniform_bytes);
    entries[num_bufs].binding = desc->uniform_binding;
    entries[num_bufs].buffer = u_buf;
    entries[num_bufs].offset = 0;
    entries[num_bufs].size = uniform_bytes;
  }

  bgl = g_wgpu.api.computePipelineGetBindGroupLayout(pipe, 0);
  if (!bgl) goto cleanup;

  WGPUBindGroupDescriptor bgd;
  memset(&bgd, 0, sizeof(bgd));
  bgd.layout = bgl;
  bgd.entryCount = total_entries;
  bgd.entries = entries;
  bg = g_wgpu.api.deviceCreateBindGroup(g_wgpu.device, &bgd);
  if (!bg) goto cleanup;

  WGPUCommandEncoderDescriptor ed;
  memset(&ed, 0, sizeof(ed));
  enc = g_wgpu.api.deviceCreateCommandEncoder(g_wgpu.device, &ed);
  if (!enc) goto cleanup;

  WGPUComputePassDescriptor cpd;
  memset(&cpd, 0, sizeof(cpd));
  pass = g_wgpu.api.commandEncoderBeginComputePass(enc, &cpd);
  if (!pass) goto cleanup;

  uint32_t wg_x = desc->wg_x > 0 ? desc->wg_x : 1u;
  uint32_t wg_y = desc->wg_y > 0 ? desc->wg_y : 1u;
  uint32_t wg_z = desc->wg_z > 0 ? desc->wg_z : 1u;
  uint32_t dx = (grid_x + wg_x - 1u) / wg_x;
  uint32_t dy = (grid_y + wg_y - 1u) / wg_y;
  uint32_t dz = (grid_z + wg_z - 1u) / wg_z;

  g_wgpu.api.computePassSetPipeline(pass, pipe);
  g_wgpu.api.computePassSetBindGroup(pass, 0, bg, 0, NULL);
  g_wgpu.api.computePassDispatchWorkgroups(pass, dx > 0 ? dx : 1u, dy > 0 ? dy : 1u, dz > 0 ? dz : 1u);
  g_wgpu.api.computePassEnd(pass);

  for (uint32_t i = 0; i < num_bufs; i++) {
    if (stag_bufs[i]) {
      uint64_t sz = bufs[i].byte_len > 0 ? ((bufs[i].byte_len + 3u) & ~(size_t)3u) : 4u;
      g_wgpu.api.commandEncoderCopyBufferToBuffer(enc, gpu_bufs[i], 0, stag_bufs[i], 0, sz);
    }
  }

  WGPUCommandBufferDescriptor cbd;
  memset(&cbd, 0, sizeof(cbd));
  cmd = g_wgpu.api.commandEncoderFinish(enc, &cbd);
  if (!cmd) goto cleanup;

  g_wgpu.api.queueSubmit(g_wgpu.queue, 1, &cmd);

  for (uint32_t i = 0; i < num_bufs; i++) {
    if (!stag_bufs[i]) continue;
    uint64_t sz = bufs[i].byte_len > 0 ? ((bufs[i].byte_len + 3u) & ~(size_t)3u) : 4u;
    MapState ms = { 0, 1 };
    g_wgpu.api.bufferMapAsync(stag_bufs[i], VERIN_WGPU_MAP_READ, 0, (size_t)sz, on_buffer_mapped, &ms);
    if (g_wgpu.api.devicePoll) {
      g_wgpu.api.devicePoll(g_wgpu.device, 1, NULL);
    }
    if (!ms.done || ms.status != 0) goto cleanup;
    const void* mapped = g_wgpu.api.bufferGetConstMappedRange(stag_bufs[i], 0, bufs[i].byte_len);
    if (!mapped) goto cleanup;
    if (bufs[i].data && bufs[i].byte_len > 0) {
      memcpy(bufs[i].data, mapped, bufs[i].byte_len);
    }
    g_wgpu.api.bufferUnmap(stag_bufs[i]);
  }

  ok = 1;

cleanup:
  if (cmd && g_wgpu.api.commandBufferRelease) g_wgpu.api.commandBufferRelease(cmd);
  if (pass && g_wgpu.api.computePassRelease) g_wgpu.api.computePassRelease(pass);
  if (enc && g_wgpu.api.commandEncoderRelease) g_wgpu.api.commandEncoderRelease(enc);
  if (bg && g_wgpu.api.bindGroupRelease) g_wgpu.api.bindGroupRelease(bg);
  if (bgl && g_wgpu.api.bindGroupLayoutRelease) g_wgpu.api.bindGroupLayoutRelease(bgl);
  if (u_buf && g_wgpu.api.bufferRelease) g_wgpu.api.bufferRelease(u_buf);
  for (uint32_t i = 0; i < num_bufs; i++) {
    if (stag_bufs && stag_bufs[i] && g_wgpu.api.bufferRelease) g_wgpu.api.bufferRelease(stag_bufs[i]);
    if (gpu_bufs && gpu_bufs[i] && g_wgpu.api.bufferRelease) g_wgpu.api.bufferRelease(gpu_bufs[i]);
  }
  free(gpu_bufs);
  free(stag_bufs);
  free(entries);
  return ok;
}

static double verin_val_as_double(VerinVal v) {
  if (verin_is_bool(v)) return (v == VERIN_TRUE) ? 1.0 : 0.0;
  if (!verin_is_num(v)) return 0.0;
  double d = 0.0;
  memcpy(&d, &v, sizeof(double));
  return d;
}

int verin_gpu_try_dispatch(
  VerinRtHeader* h,
  uint32_t kernel_id,
  int64_t gx,
  int64_t gy,
  int64_t gz,
  uint32_t nargs,
  const VerinVal* args
) {
  (void)h;
  if (kernel_id >= verin_gpu_kernel_count) return 0;
  if (gx <= 0 || gy <= 0 || gz <= 0) return 0;
  if (!verin_gpu_available()) return 0;

  const VerinGpuKernelDesc* desc = &verin_gpu_kernels[kernel_id];
  const char* force_env = getenv("VERIN_GPU_FORCE");
  int force = (force_env && force_env[0] == '1');
  uint64_t total_threads = (uint64_t)gx * (uint64_t)gy * (uint64_t)gz;
  if (!force && desc->gpu_threshold > 0 && total_threads < desc->gpu_threshold) {
    return 0;
  }

  VerinGpuBufArg stack_bufs[32];
  VerinGpuBufArg* bufs = desc->num_bufs <= 32 ? stack_bufs : (VerinGpuBufArg*)malloc(desc->num_bufs * sizeof(VerinGpuBufArg));
  if (!bufs) return 0;

  for (uint32_t i = 0; i < desc->num_bufs; i++) {
    const VerinGpuBufDesc* bd = &desc->bufs[i];
    if (bd->param_index >= nargs) {
      if (bufs != stack_bufs) free(bufs);
      return 0;
    }
    VerinVal v = args[bd->param_index];
    if (bd->soa_field_index >= 0) {
      if (!verin_is_struct_v(v)) {
        if (bufs != stack_bufs) free(bufs);
        return 0;
      }
      VerinStruct* st = verin_as_struct(v);
      if (!st || !st->desc || (uint32_t)bd->soa_field_index >= st->desc->nfields) {
        if (bufs != stack_bufs) free(bufs);
        return 0;
      }
      v = st->fields[bd->soa_field_index];
    }
    if (!verin_is_tbuf_v(v)) {
      if (bufs != stack_bufs) free(bufs);
      return 0;
    }
    VerinTypedBuf* tb = verin_as_tbuf(v);
    if (!tb || !tb->data) {
      if (bufs != stack_bufs) free(bufs);
      return 0;
    }
    /* Verify 4-byte WGSL element stride matches VerinTypedBuf */
    if (tb->elem_size != 4) {
      if (bufs != stack_bufs) free(bufs);
      return 0;
    }
    bufs[i].data = tb->data;
    bufs[i].byte_len = (size_t)tb->len * (size_t)tb->elem_size;
    bufs[i].is_write = bd->is_write;
    bufs[i].elem_type = bd->elem_type;
    bufs[i]._pad = 0;
  }

  uint8_t uniform_stack[256];
  uint8_t* udata = NULL;
  if (desc->uniform_bytes > 0) {
    udata = desc->uniform_bytes <= sizeof(uniform_stack) ? uniform_stack : (uint8_t*)calloc(1, desc->uniform_bytes);
    if (!udata) {
      if (bufs != stack_bufs) free(bufs);
      return 0;
    }
    memset(udata, 0, desc->uniform_bytes);
    for (uint32_t i = 0; i < desc->num_uniform_fields; i++) {
      const VerinGpuUniformFieldDesc* uf = &desc->uniform_fields[i];
      if (uf->param_index >= nargs || uf->offset + 4 > desc->uniform_bytes) continue;
      VerinVal v = args[uf->param_index];
      if (uf->is_bool) {
        uint32_t b = (v == VERIN_TRUE) ? 1u : 0u;
        memcpy(udata + uf->offset, &b, 4);
      } else if (uf->elem_type == VERIN_GPU_T_F32) {
        float f = (float)verin_val_as_double(v);
        memcpy(udata + uf->offset, &f, 4);
      } else if (uf->elem_type == VERIN_GPU_T_I32) {
        int32_t iv = (int32_t)verin_val_as_double(v);
        memcpy(udata + uf->offset, &iv, 4);
      } else {
        uint32_t uv = (uint32_t)verin_val_as_double(v);
        memcpy(udata + uf->offset, &uv, 4);
      }
    }
  }

  int res = verin_gpu_dispatch(
    kernel_id,
    desc,
    (uint32_t)gx,
    (uint32_t)gy,
    (uint32_t)gz,
    bufs,
    desc->num_bufs,
    udata,
    desc->uniform_bytes
  );

  if (udata && udata != uniform_stack) free(udata);
  if (bufs != stack_bufs) free(bufs);
  return res;
}
