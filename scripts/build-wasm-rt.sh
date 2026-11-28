#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

clang --target=wasm32 -std=c11 -O3 -mbulk-memory -msimd128 -msign-ext -mnontrapping-fptoint -nostdlib \
  -I"$ROOT/runtime/wasm32/include" -I"$ROOT/runtime" \
  -c "$ROOT/runtime/statescript_rt.c" -o "$TMP/rt.o"

clang --target=wasm32 -std=c11 -O3 -mbulk-memory -msimd128 -msign-ext -mnontrapping-fptoint -nostdlib -fno-builtin \
  -I"$ROOT/runtime/wasm32/include" -I"$ROOT/runtime" \
  -c "$ROOT/runtime/wasm32/libc_shim.c" -o "$TMP/shim.o"

wasm-ld --no-entry --export-all --export-memory --initial-memory=524288 \
  --stack-first -z stack-size=65536 \
  "$TMP/rt.o" "$TMP/shim.o" -o "$ROOT/runtime/statescript_rt.wasm"

ls -lh "$ROOT/runtime/statescript_rt.wasm"
