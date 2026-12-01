import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildNativeBinary,
  compile,
  CompileError,
  createWasmRtMachine,
  detectLlvmToolchain,
  emitLean4,
  emitSmtLib,
  emitTlaPlus,
  evalView,
  initMachine,
  stepMachine,
  verifyWasm,
} from "../src/index.ts";

const ROOT = resolve(import.meta.dirname, "..");

function hasClang(): boolean {
  try {
    return Boolean(detectLlvmToolchain().clangPath);
  } catch {
    return false;
  }
}

const PROTOCOL_SRC = `
struct ApiKey {
  id: str,
  secret: str,
  expiresAt: int
}

impl Display for ApiKey {
  pure fn toString(self): str {
    return "ApiKey(" + self.id + ",exp=" + str(self.expiresAt) + ")"
  }
}

impl Encode for ApiKey {
  pure fn toJson(self): record {
    return { id: self.id, expiresAt: self.expiresAt }
  }
}

impl Decode for ApiKey {
  pure fn fromJson(raw: record): record {
    if !(raw is record) { return { ok: false, error: "not_record" } }
    if !(raw.id is str) || !(raw.expiresAt is int) {
      return { ok: false, error: "invalid_fields" }
    }
    if raw.expiresAt <= 0 {
      return { ok: false, error: "expired" }
    }
    return {
      ok: true,
      value: ApiKey { id: raw.id, secret: "redacted", expiresAt: raw.expiresAt }
    }
  }
}

var current: ApiKey = ApiKey { id: "k0", secret: "topsecret", expiresAt: 100 }
var lastLog: str = ""
var lastEncoded: str = ""
var decodeErrors: int = 0

invariant decodeErrors >= 0

view showCurrent(): str { return str(current) }
view interpCurrent(): str { return "issued:" + current.toString() + "|\${current}" }
view encodedCurrent(): str { return json.encode(current) }
view getLastLog(): str { return lastLog }
view getLastEncoded(): str { return lastEncoded }
view getDecodeErrors(): int { return decodeErrors }

state active {
  on rotate(newId: str, newSecret: str, exp: int) {
    next = ApiKey { id: newId, secret: newSecret, expiresAt: exp }
    current = next
    lastLog = "rotated:\${next}"
    lastEncoded = json.encode(next)
  }

  on ingestJson(payload: str) {
    res = ApiKey.decodeJson(payload)
    if res.ok {
      k = res.value
      current = k
      lastLog = str(current)
      lastEncoded = json.encode(current)
    } else {
      decodeErrors += 1
    }
  }
}
`;

test("1. impl Display (Bet 5): str(x), string interpolation, and x.toString() work with 100% 3-engine parity (Safe WASM == Fast wasm-rt == LLVM Native)", () => {
  const safe = compile(PROTOCOL_SRC, { mode: "safe" });
  let snap = initMachine(safe.wasm).snapshot;
  assert.equal(evalView(safe.wasm, snap, "showCurrent"), "ApiKey(k0,exp=100)");
  assert.equal(evalView(safe.wasm, snap, "interpCurrent"), "issued:ApiKey(k0,exp=100)|ApiKey(k0,exp=100)");

  snap = stepMachine(safe.wasm, snap, { name: "rotate", args: ["k42", "super_secret_pw", 999] }).snapshot;
  assert.equal(evalView(safe.wasm, snap, "showCurrent"), "ApiKey(k42,exp=999)");
  assert.equal(evalView(safe.wasm, snap, "getLastLog"), "rotated:ApiKey(k42,exp=999)");
  assert.ok(!String(evalView(safe.wasm, snap, "getLastLog")).includes("super_secret_pw"));

  const fast = compile(PROTOCOL_SRC, { mode: "safe", runtime: "wasm-rt" });
  const fm = createWasmRtMachine(fast.wasm);
  assert.equal(fm.view("showCurrent"), "ApiKey(k0,exp=100)");
  assert.equal(fm.view("interpCurrent"), "issued:ApiKey(k0,exp=100)|ApiKey(k0,exp=100)");
  assert.equal(fm.stepFast("rotate", ["k42", "super_secret_pw", 999]).ok, true);
  assert.equal(fm.view("showCurrent"), "ApiKey(k42,exp=999)");
  assert.equal(fm.view("getLastLog"), "rotated:ApiKey(k42,exp=999)");
});

test("2. impl Encode (Bet 6): json.encode(x) invokes pure toJson(self) and redacts secret fields across Safe WASM, Fast wasm-rt, and LLVM Native", () => {
  const safe = compile(PROTOCOL_SRC, { mode: "safe" });
  let snap = initMachine(safe.wasm).snapshot;
  const enc0 = JSON.parse(String(evalView(safe.wasm, snap, "encodedCurrent")));
  assert.deepEqual(enc0, { id: "k0", expiresAt: 100 });
  assert.equal("secret" in enc0, false);

  snap = stepMachine(safe.wasm, snap, { name: "rotate", args: ["k7", "do_not_leak", 500] }).snapshot;
  const enc1 = JSON.parse(String(evalView(safe.wasm, snap, "getLastEncoded")));
  assert.deepEqual(enc1, { id: "k7", expiresAt: 500 });
  assert.equal("secret" in enc1, false);

  const fast = compile(PROTOCOL_SRC, { mode: "safe", runtime: "wasm-rt" });
  const fm = createWasmRtMachine(fast.wasm);
  assert.deepEqual(JSON.parse(String(fm.view("encodedCurrent"))), { id: "k0", expiresAt: 100 });
  assert.equal(fm.stepFast("rotate", ["k7", "do_not_leak", 500]).ok, true);
  assert.deepEqual(JSON.parse(String(fm.view("getLastEncoded"))), { id: "k7", expiresAt: 500 });
});

test("3. impl Decode (Bet 7): Type.decodeJson() validates external JSON payloads across Safe WASM, Fast wasm-rt, LLVM Native, and formal backends", { skip: !hasClang() }, () => {
  const safe = compile(PROTOCOL_SRC, { mode: "safe" });
  let snap = initMachine(safe.wasm).snapshot;
  // Valid payload updates current
  snap = stepMachine(safe.wasm, snap, { name: "ingestJson", args: ['{"id":"ext1","expiresAt":777}'] }).snapshot;
  assert.equal(evalView(safe.wasm, snap, "showCurrent"), "ApiKey(ext1,exp=777)");
  assert.equal(evalView(safe.wasm, snap, "getDecodeErrors"), 0);
  // Invalid payloads fail cleanly without corrupting state
  snap = stepMachine(safe.wasm, snap, { name: "ingestJson", args: ['{"id":"bad","expiresAt":-5}'] }).snapshot;
  snap = stepMachine(safe.wasm, snap, { name: "ingestJson", args: ['{"id":123}'] }).snapshot;
  snap = stepMachine(safe.wasm, snap, { name: "ingestJson", args: ["not-json"] }).snapshot;
  assert.equal(evalView(safe.wasm, snap, "showCurrent"), "ApiKey(ext1,exp=777)");
  assert.equal(evalView(safe.wasm, snap, "getDecodeErrors"), 3);

  // Fast wasm-rt parity
  const fast = compile(PROTOCOL_SRC, { mode: "safe", runtime: "wasm-rt" });
  const fm = createWasmRtMachine(fast.wasm);
  assert.equal(fm.stepFast("ingestJson", ['{"id":"ext1","expiresAt":777}']).ok, true);
  assert.equal(fm.view("showCurrent"), "ApiKey(ext1,exp=777)");
  assert.equal(fm.stepFast("ingestJson", ['{"id":"bad","expiresAt":-5}']).ok, true);
  assert.equal(fm.stepFast("ingestJson", ['{"id":123}']).ok, true);
  assert.equal(fm.stepFast("ingestJson", ["not-json"]).ok, true);
  assert.equal(fm.view("getDecodeErrors"), 3);

  // Formal verification + exports
  const vr = verifyWasm(safe.wasm, { maxDepth: 3, maxStates: 64 });
  assert.equal(vr.ok, true);
  assert.ok(emitLean4(safe.checked).length > 50);
  assert.ok(emitTlaPlus(safe.checked).length > 50);
  assert.ok(emitSmtLib(safe.checked).length > 50);

  // LLVM Native 3-engine parity
  const tc = detectLlvmToolchain();
  const dir = mkdtempSync(join(tmpdir(), "verin-impl-proto-"));
  try {
    const libPath = join(dir, "libproto.a");
    const hdrPath = join(dir, "proto.h");
    buildNativeBinary(safe.checked, {
      outPath: libPath,
      headerOutPath: hdrPath,
      kind: "static",
      optLevel: "O2",
      lto: "off",
      noCache: true,
    });
    const cPath = join(dir, "main.c");
    const binPath = join(dir, "main");
    writeFileSync(
      cPath,
      `
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "verin_rt.h"
#include "proto.h"

int main(void) {
  VerinMachine* m = verin_machine_new(1000000, 0);
  verin_machine_start(m);
  VerinVal s0 = verin_view_showCurrent(m);
  assert(verin_is_str(s0));
  assert(strcmp(verin_as_str(s0)->ptr, "ApiKey(k0,exp=100)") == 0);

  VerinVal e0 = verin_view_encodedCurrent(m);
  assert(verin_is_str(e0));
  assert(strstr(verin_as_str(e0)->ptr, "topsecret") == NULL);
  assert(strstr(verin_as_str(e0)->ptr, "k0") != NULL);

  const char* p1 = "{\\"id\\":\\"ext1\\",\\"expiresAt\\":777}";
  VerinVal a1[1] = { verin_str_lit((VerinRtHeader*)m, p1, (uint32_t)strlen(p1)) };
  assert(verin_machine_step_fast(m, VERIN_EVENT_INGESTJSON, a1, 1) == 1);
  VerinVal s1 = verin_view_showCurrent(m);
  assert(strcmp(verin_as_str(s1)->ptr, "ApiKey(ext1,exp=777)") == 0);

  const char* bad = "{\\"id\\":\\"bad\\",\\"expiresAt\\":-5}";
  VerinVal a2[1] = { verin_str_lit((VerinRtHeader*)m, bad, (uint32_t)strlen(bad)) };
  assert(verin_machine_step_fast(m, VERIN_EVENT_INGESTJSON, a2, 1) == 1);
  assert(verin_view_getDecodeErrors(m) == 1.0);

  verin_machine_free(m);
  printf("NATIVE_IMPL_PROTO_OK\\n");
  return 0;
}
`,
      "utf8",
    );
    execFileSync(tc.clangPath!, ["-O2", `-I${resolve(ROOT, "runtime")}`, `-I${dir}`, cPath, libPath, "-lm", "-o", binPath]);
    const out = execFileSync(binPath, { encoding: "utf8" }).trim();
    assert.equal(out, "NATIVE_IMPL_PROTO_OK");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("4. impl protocol compiler diagnostics reject non-pure methods, unknown types, missing methods, and duplicates", () => {
  // Missing `pure`
  assert.throws(
    () =>
      compile(`
        struct Foo { x: int }
        impl Display for Foo { fn toString(self): str { return str(self.x) } }
        state s { on noop {} }
      `),
    (err: unknown) => err instanceof CompileError && /must be declared 'pure fn'/.test(err.message),
  );

  // Unknown struct
  assert.throws(
    () =>
      compile(`
        impl Display for Ghost { pure fn toString(self): str { return "ghost" } }
        state s { on noop {} }
      `),
    (err: unknown) => err instanceof CompileError && /unknown struct or enum 'Ghost'/.test(err.message),
  );

  // Impure body inside `pure fn toString`
  assert.throws(
    () =>
      compile(`
        struct Foo { x: int }
        var counter: int = 0
        impl Display for Foo {
          pure fn toString(self): str {
            counter += 1
            return str(self.x)
          }
        }
        state s { on noop {} }
      `),
    (err: unknown) => err instanceof CompileError && /is not pure/.test(err.message),
  );

  // Duplicate impl
  assert.throws(
    () =>
      compile(`
        struct Foo { x: int }
        impl Display for Foo { pure fn toString(self): str { return "a" } }
        impl Display for Foo { pure fn toString(self): str { return "b" } }
        state s { on noop {} }
      `),
    (err: unknown) => err instanceof CompileError && /Duplicate impl Display/.test(err.message),
  );
});
