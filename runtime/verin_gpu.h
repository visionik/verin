/*
 * Verin Pluggable Native GPU Backend ABI (runtime/verin_gpu.h)
 *
 * Backend-neutral dispatch interface implemented first by WebGPU
 * (`runtime/verin_gpu_webgpu.c` via dynamic `wgpu-native` / Dawn),
 * and designed for future drop-in Metal, CUDA, ROCm, and Vulkan backends.
 */
#ifndef VERIN_GPU_H
#define VERIN_GPU_H

#include <stddef.h>
#include <stdint.h>
#include "verin_rt.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef enum VerinGpuElemType {
  VERIN_GPU_T_F32 = 0,
  VERIN_GPU_T_I32 = 1,
  VERIN_GPU_T_U32 = 2
} VerinGpuElemType;

typedef struct VerinGpuBufDesc {
  uint32_t binding;
  uint32_t param_index;
  int32_t  soa_field_index; /* -1 for regular typed array, >= 0 for SoA struct field */
  uint8_t  elem_type;       /* VerinGpuElemType */
  uint8_t  is_write;        /* 0 = storage read, 1 = storage read_write */
  uint8_t  is_atomic;       /* 1 if WGSL atomic<T> */
  uint8_t  _pad;
} VerinGpuBufDesc;

typedef struct VerinGpuUniformFieldDesc {
  uint32_t param_index;
  uint32_t offset;
  uint8_t  elem_type; /* VerinGpuElemType */
  uint8_t  is_bool;
  uint16_t _pad;
} VerinGpuUniformFieldDesc;

typedef struct VerinGpuKernelDesc {
  const char* name;
  const char* wgsl;
  uint32_t wg_x;
  uint32_t wg_y;
  uint32_t wg_z;
  uint32_t gpu_threshold;
  uint32_t num_bufs;
  const VerinGpuBufDesc* bufs;
  uint32_t uniform_binding; /* UINT32_MAX if no uniform buffer */
  uint32_t uniform_bytes;   /* 16-byte aligned */
  uint32_t num_uniform_fields;
  const VerinGpuUniformFieldDesc* uniform_fields;
} VerinGpuKernelDesc;

typedef struct VerinGpuBufArg {
  void*    data;
  size_t   byte_len;
  uint8_t  is_write;
  uint8_t  elem_type;
  uint16_t _pad;
} VerinGpuBufArg;

/* Generated per-module kernel descriptor registry (emitted by native-build.ts) */
extern const uint32_t verin_gpu_kernel_count;
extern const VerinGpuKernelDesc verin_gpu_kernels[];

/* Backend lifecycle & low-level dispatch hooks (implemented by each GPU backend) */
int         verin_gpu_init(void);
int         verin_gpu_available(void);
const char* verin_gpu_backend_name(void);
int         verin_gpu_dispatch(
  uint32_t kernel_id,
  const VerinGpuKernelDesc* desc,
  uint32_t grid_x,
  uint32_t grid_y,
  uint32_t grid_z,
  const VerinGpuBufArg* bufs,
  uint32_t num_bufs,
  const void* uniform_data,
  uint32_t uniform_bytes
);
void        verin_gpu_shutdown(void);

/* High-level LLVM entrypoint: unpacks VerinVal args & dispatches or returns 0 for CPU fallback */
int         verin_gpu_try_dispatch(
  VerinRtHeader* h,
  uint32_t kernel_id,
  int64_t gx,
  int64_t gy,
  int64_t gz,
  uint32_t nargs,
  const VerinVal* args
);

#ifdef __cplusplus
}
#endif

#endif /* VERIN_GPU_H */
