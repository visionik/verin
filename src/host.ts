import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { resolve, relative, join } from "node:path";
import type { CapabilityManifest, StateManifestEntry } from "./checker.ts";
import { BIN_OP_CODES, UN_OP_CODES } from "./wasm-emit.ts";

export interface EmbeddedManifest extends CapabilityManifest {
  eventIds: Record<string, number>;
}

export interface JournalEntry {
  seq: number;
  kind: "init" | "transition" | "refusal" | "finish";
  fromState?: string;
  toState?: string;
  event?: string;
  reason?: string;
  allowedEvents?: string[];
  prevHash: string;
  hash: string;
}

export interface Snapshot {
  version: string;
  wasmHash: string;
  state: string;
  stateArgs: Record<string, unknown>;
  inputs: Record<string, unknown>;
  rootVars: Record<string, unknown>;
  stateVars: Record<string, unknown>;
  done: boolean;
  output?: unknown;
  waiting?: {
    events: string[];
    timers: Array<{ id: string; kind: "after" | "every"; durationMs: number; durationRaw: string }>;
  };
  transitionSeq: number;
  journal: JournalEntry[];
}

export interface StepEvent {
  name: string;
  args?: unknown[];
}

export interface StepResult {
  ok: boolean;
  refused?: {
    event: string;
    state: string;
    reason: string;
    allowedEvents: string[];
  };
  snapshot: Snapshot;
  done: boolean;
  output?: unknown;
  ptyOutput: string;
  fuelUsed: number;
}

export interface HostOptions {
  cwd?: string;
  allow?: string[];
  fuelLimit?: number;
  onPtyWrite?: (chunk: string) => void;
  texts?: Record<string, string>;
}

interface WasmExports {
  memory: WebAssembly.Memory;
  init_machine: () => void;
  enter_state: (stateId: number) => void;
  exit_state: (stateId: number) => void;
  handle_event: (stateId: number, eventId: number) => number;
}

export function readManifest(wasmBytes: Uint8Array): EmbeddedManifest {
  const mod = new WebAssembly.Module(wasmBytes as BufferSource);
  const sections = WebAssembly.Module.customSections(mod, "statescript.manifest");
  if (sections.length === 0) {
    throw new Error("WASM module is missing custom section 'statescript.manifest'");
  }
  const text = new TextDecoder().decode(new Uint8Array(sections[0]));
  return JSON.parse(text) as EmbeddedManifest;
}

export function verifyJournal(journal: JournalEntry[]): { ok: boolean; error?: string } {
  let prev = "genesis";
  for (let i = 0; i < journal.length; i++) {
    const entry = journal[i];
    if (entry.prevHash !== prev) {
      return { ok: false, error: `Hash chain break at seq ${entry.seq}: expected prevHash ${prev}, got ${entry.prevHash}` };
    }
    const expected = hashJournalEntry({ ...entry, hash: "" });
    if (entry.hash !== expected) {
      return { ok: false, error: `Tampered journal entry at seq ${entry.seq}` };
    }
    prev = entry.hash;
  }
  return { ok: true };
}

function hashJournalEntry(entry: Omit<JournalEntry, "hash"> & { hash?: string }): string {
  const { hash: _ignored, ...body } = entry;
  const canonical = JSON.stringify(body);
  return createHash("sha256").update(canonical).digest("hex");
}

function appendJournal(
  journal: JournalEntry[],
  fields: Omit<JournalEntry, "seq" | "prevHash" | "hash">,
): void {
  const prevHash = journal.length > 0 ? journal[journal.length - 1].hash : "genesis";
  const partial = { seq: journal.length + 1, ...fields, prevHash };
  const hash = hashJournalEntry(partial);
  journal.push({ ...partial, hash });
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function initMachine(
  wasmBytes: Uint8Array,
  inputs: Record<string, unknown> = {},
  options: HostOptions = {},
): StepResult {
  const manifest = readManifest(wasmBytes);
  enforceCapabilities(manifest, options.allow);

  const snapshot: Snapshot = {
    version: manifest.version,
    wasmHash: sha256Hex(wasmBytes),
    state: manifest.initialState,
    stateArgs: {},
    inputs: { ...inputs },
    rootVars: {},
    stateVars: {},
    done: false,
    transitionSeq: 0,
    journal: [],
  };

  appendJournal(snapshot.journal, { kind: "init", toState: manifest.initialState });

  const rt = createRuntime(wasmBytes, manifest, snapshot, options);
  rt.exports.init_machine();
  rt.enterAndSettle(manifest.initialState, []);
  return rt.toStepResult(true);
}

export function stepMachine(
  wasmBytes: Uint8Array,
  savedSnapshot: Snapshot,
  event: StepEvent,
  options: HostOptions = {},
): StepResult {
  const manifest = readManifest(wasmBytes);
  enforceCapabilities(manifest, options.allow);

  // Clone snapshot so caller's saved copy stays immutable
  const snapshot: Snapshot = JSON.parse(JSON.stringify(savedSnapshot)) as Snapshot;
  if (snapshot.done) {
    return {
      ok: false,
      refused: {
        event: event.name,
        state: snapshot.state,
        reason: `Machine is already in final state '${snapshot.state}'`,
        allowedEvents: [],
      },
      snapshot,
      done: true,
      output: snapshot.output,
      ptyOutput: "",
      fuelUsed: 0,
    };
  }

  const stateEntry = manifest.states.find((s) => s.name === snapshot.state);
  if (!stateEntry) {
    throw new Error(`Snapshot references unknown state '${snapshot.state}'`);
  }

  const rt = createRuntime(wasmBytes, manifest, snapshot, options);
  const eventId = manifest.eventIds[event.name];
  const allowed = [
    ...stateEntry.events,
    ...stateEntry.timers.map((_, idx) => `__timer_${stateEntry.name}_${idx}__`),
  ];

  if (eventId === undefined) {
    const reason = `Event '${event.name}' is not allowed in state '${snapshot.state}'`;
    appendJournal(snapshot.journal, {
      kind: "refusal",
      fromState: snapshot.state,
      event: event.name,
      reason,
      allowedEvents: allowed,
    });
    return rt.toStepResult(false, { event: event.name, state: snapshot.state, reason, allowedEvents: allowed });
  }

  rt.setCurrentEventArgs(event.args ?? []);
  const handled = rt.exports.handle_event(stateEntry.id, eventId);

  if (handled === 0) {
    const reason = `Event '${event.name}' refused in state '${snapshot.state}' (no matching handler or guard failed)`;
    appendJournal(snapshot.journal, {
      kind: "refusal",
      fromState: snapshot.state,
      event: event.name,
      reason,
      allowedEvents: allowed,
    });
    return rt.toStepResult(false, { event: event.name, state: snapshot.state, reason, allowedEvents: allowed });
  }

  // If the event handler queued a transition, run exit -> commit -> enter -> settle!
  const pending = rt.consumePendingTransition();
  if (pending) {
    rt.performTransition(stateEntry, pending.targetId, pending.args, event.name);
  } else {
    rt.refreshWaiting();
  }

  return rt.toStepResult(true);
}

function enforceCapabilities(manifest: EmbeddedManifest, allow?: string[]): void {
  if (!allow) return;
  const allowSet = new Set(allow);
  for (const cap of manifest.capabilities) {
    if (!allowSet.has(cap)) {
      throw new Error(`Capability policy denied: module requires '${cap}', allowed: [${allow.join(", ")}]`);
    }
  }
}

function createRuntime(
  wasmBytes: Uint8Array,
  manifest: EmbeddedManifest,
  snapshot: Snapshot,
  options: HostOptions,
) {
  const stateById = new Map<number, StateManifestEntry>(manifest.states.map((s) => [s.id, s]));
  const stateByName = new Map<string, StateManifestEntry>(manifest.states.map((s) => [s.name, s]));

  // Opaque host handle table (0 = null)
  const handles: unknown[] = [null];
  const alloc = (val: unknown): number => {
    if (val === null || val === undefined) return 0;
    handles.push(val);
    return handles.length - 1;
  };
  const deref = (h: number): unknown => handles[h];

  const locals = new Map<string, unknown>();
  if (options.texts) {
    for (const [k, v] of Object.entries(options.texts)) {
      locals.set(k, v);
    }
  }

  const cwdStack: string[] = [resolve(options.cwd ?? process.cwd())];
  let subjectHandle = 0;
  let currentEventArgs: unknown[] = [];
  let pendingTransition: { targetId: number; args: unknown[] } | null = null;
  let transitionedFlag = false;
  let ptyBuf = "";
  let fuelUsed = 0;
  const fuelLimit = options.fuelLimit ?? 1_000_000;
  const decoder = new TextDecoder();
  let wasmMemory: WebAssembly.Memory;

  const readMemStr = (ptr: number, len: number): string => {
    return decoder.decode(new Uint8Array(wasmMemory.buffer, ptr, len));
  };

  const toText = (v: unknown): string => {
    if (v === null || v === undefined) return "";
    if (typeof v === "string") return v;
    if (typeof v === "object" && v !== null && "stdout" in v && typeof (v as { stdout: unknown }).stdout === "string") {
      return (v as { stdout: string }).stdout;
    }
    if (typeof v === "object" && v !== null && "text" in v && typeof (v as { text: unknown }).text === "string") {
      return (v as { text: string }).text;
    }
    return String(v);
  };

  const resolveConfinedPath = (p: string): string => {
    const root = cwdStack[0];
    const base = cwdStack[cwdStack.length - 1];
    const full = resolve(base, p);
    const rel = relative(root, full);
    if (rel.startsWith("..") || rel.includes("/../")) {
      throw new Error(`Path '${p}' escapes confined root '${root}'`);
    }
    return full;
  };

  const env: Record<string, (...args: any[]) => any> = {
    str_const: (ptr: number, len: number) => alloc(readMemStr(ptr, len)),
    int_const: (val: bigint) => alloc(Number(val)),
    float_const: (val: number) => alloc(val),
    bool_const: (val: number) => alloc(val !== 0),
    null_const: () => 0,
    list_new: () => alloc([]),
    list_push: (listH: number, itemH: number) => {
      (deref(listH) as unknown[]).push(deref(itemH));
      return listH;
    },
    rec_new: () => alloc({}),
    rec_set: (recH: number, kPtr: number, kLen: number, valH: number) => {
      (deref(recH) as Record<string, unknown>)[readMemStr(kPtr, kLen)] = deref(valH);
      return recH;
    },
    get_var: (nPtr: number, nLen: number) => {
      const name = readMemStr(nPtr, nLen);
      if (locals.has(name)) return alloc(locals.get(name));
      if (name in snapshot.stateArgs) return alloc(snapshot.stateArgs[name]);
      if (name in snapshot.stateVars) return alloc(snapshot.stateVars[name]);
      if (name in snapshot.rootVars) return alloc(snapshot.rootVars[name]);
      if (name in snapshot.inputs) return alloc(snapshot.inputs[name]);
      return 0;
    },
    set_var: (nPtr: number, nLen: number, valH: number) => {
      const name = readMemStr(nPtr, nLen);
      const val = deref(valH);
      if (name in snapshot.stateVars) snapshot.stateVars[name] = val;
      else if (name in snapshot.rootVars) snapshot.rootVars[name] = val;
      else locals.set(name, val);
    },
    set_local: (nPtr: number, nLen: number, valH: number) => {
      locals.set(readMemStr(nPtr, nLen), deref(valH));
    },
    set_durable: (nPtr: number, nLen: number, valH: number, scopeKind: number) => {
      const name = readMemStr(nPtr, nLen);
      const val = deref(valH);
      if (scopeKind === 0) snapshot.rootVars[name] = val;
      else snapshot.stateVars[name] = val;
    },
    input_present: (nPtr: number, nLen: number) => {
      const name = readMemStr(nPtr, nLen);
      return name in snapshot.inputs && snapshot.inputs[name] !== undefined ? 1 : 0;
    },
    set_input_default: (nPtr: number, nLen: number, valH: number) => {
      const name = readMemStr(nPtr, nLen);
      snapshot.inputs[name] = deref(valH);
    },
    get_prop: (objH: number, kPtr: number, kLen: number) => {
      const obj = deref(objH);
      const prop = readMemStr(kPtr, kLen);
      if (obj === null || obj === undefined) return 0;
      if (prop === "len") {
        if (typeof obj === "string" || Array.isArray(obj)) return alloc(obj.length);
        if (typeof obj === "object") return alloc(Object.keys(obj).length);
      }
      if (typeof obj === "object" && prop in (obj as Record<string, unknown>)) {
        return alloc((obj as Record<string, unknown>)[prop]);
      }
      return 0;
    },
    get_index: (objH: number, idxH: number) => {
      const obj = deref(objH);
      const idx = deref(idxH);
      if (Array.isArray(obj) && typeof idx === "number") return alloc(obj[idx]);
      if (obj && typeof obj === "object") return alloc((obj as Record<string, unknown>)[String(idx)]);
      return 0;
    },
    bin_op: (op: number, lhsH: number, rhsH: number) => {
      const a = deref(lhsH) as any;
      const b = deref(rhsH) as any;
      switch (op) {
        case BIN_OP_CODES["+"]: return alloc(typeof a === "string" || typeof b === "string" ? String(a) + String(b) : a + b);
        case BIN_OP_CODES["-"]: return alloc(a - b);
        case BIN_OP_CODES["*"]: return alloc(a * b);
        case BIN_OP_CODES["/"]: return alloc(a / b);
        case BIN_OP_CODES["%"]: return alloc(a % b);
        case BIN_OP_CODES["=="]: return alloc(a === b);
        case BIN_OP_CODES["!="]: return alloc(a !== b);
        case BIN_OP_CODES["<"]: return alloc(a < b);
        case BIN_OP_CODES["<="]: return alloc(a <= b);
        case BIN_OP_CODES[">"]: return alloc(a > b);
        case BIN_OP_CODES[">="]: return alloc(a >= b);
        case BIN_OP_CODES["&&"]: return alloc(Boolean(a) ? b : a);
        case BIN_OP_CODES["||"]: return alloc(Boolean(a) ? a : b);
        case BIN_OP_CODES["??"]: return alloc(a !== null && a !== undefined ? a : b);
        default: throw new Error(`Unknown bin_op ${op}`);
      }
    },
    un_op: (op: number, valH: number) => {
      const a = deref(valH) as any;
      if (op === UN_OP_CODES["!"]) return alloc(!a);
      if (op === UN_OP_CODES["-"]) return alloc(-a);
      throw new Error(`Unknown un_op ${op}`);
    },
    is_truthy: (valH: number) => (deref(valH) ? 1 : 0),
    str_concat: (aH: number, bH: number) => alloc(toText(deref(aH)) + toText(deref(bH))),
    set_subject: (h: number) => { subjectHandle = h; },
    get_subject: () => subjectHandle,
    iter_len: (listH: number) => {
      const v = deref(listH);
      return Array.isArray(v) ? v.length : 0;
    },
    iter_get: (listH: number, idx: number) => {
      const v = deref(listH) as unknown[];
      return alloc(v[idx]);
    },
    sort_by_keys: (listH: number, keysH: number, desc: number) => {
      const list = deref(listH) as unknown[];
      const keys = deref(keysH) as any[];
      const paired = list.map((item, i) => ({ item, key: keys[i] }));
      paired.sort((a, b) => {
        const cmp = a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
        return desc ? -cmp : cmp;
      });
      return alloc(paired.map((p) => p.item));
    },
    push_cwd: (dirH: number) => {
      cwdStack.push(resolveConfinedPath(String(deref(dirH))));
    },
    pop_cwd: () => {
      if (cwdStack.length > 1) cwdStack.pop();
    },
    event_arg: (idx: number) => alloc(currentEventArgs[idx]),
    fuel_tick: (cost: number) => {
      fuelUsed += cost;
      if (fuelUsed > fuelLimit) {
        throw new Error(`Fuel budget exceeded (${fuelUsed} > ${fuelLimit})`);
      }
    },
    transition: (targetId: number, argsListH: number) => {
      pendingTransition = { targetId, args: (deref(argsListH) as unknown[]) ?? [] };
      transitionedFlag = true;
    },
    finish: (finalStateId: number, resultH: number) => {
      const st = stateById.get(finalStateId);
      const finalName = st?.name ?? "done";
      const val = deref(resultH);
      snapshot.state = finalName;
      snapshot.done = true;
      snapshot.output = val;
      snapshot.waiting = undefined;
      transitionedFlag = true;
      appendJournal(snapshot.journal, { kind: "finish", toState: finalName });
    },
    has_transitioned: () => (transitionedFlag ? 1 : 0),
    call_shell: (argvH: number, stdinH: number, tryMode: number) => {
      const rawArgs = deref(argvH) as unknown[];
      const argv: string[] = [];
      for (const a of rawArgs) {
        if (Array.isArray(a)) argv.push(...a.map(String));
        else argv.push(String(a));
      }
      const cmd = argv[0];
      const cmdArgs = argv.slice(1);
      const stdinText = stdinH !== 0 ? toText(deref(stdinH)) : undefined;
      try {
        const stdout = execFileSync(cmd, cmdArgs, {
          cwd: cwdStack[cwdStack.length - 1],
          input: stdinText,
          encoding: "utf8",
          stdio: ["pipe", "pipe", "pipe"],
        });
        return alloc({ ok: true, code: 0, stdout, stderr: "" });
      } catch (err: any) {
        const res = {
          ok: false,
          code: typeof err.status === "number" ? err.status : 1,
          stdout: String(err.stdout ?? ""),
          stderr: String(err.stderr ?? err.message ?? ""),
        };
        if (tryMode) return alloc(res);
        throw new Error(`Shell command failed (exit ${res.code}): ${argv.join(" ")}\n${res.stderr}`);
      }
    },
    call_host: (nsPtr: number, nsLen: number, fnPtr: number, fnLen: number, argsH: number, tryMode: number) => {
      const ns = readMemStr(nsPtr, nsLen);
      const fn = readMemStr(fnPtr, fnLen);
      const args = (deref(argsH) as any[]) ?? [];
      try {
        return alloc(dispatchHostCall(ns, fn, args));
      } catch (err: any) {
        if (tryMode) return alloc({ ok: false, error: err?.message ?? String(err) });
        throw err;
      }
    },
  };

  const dispatchHostCall = (ns: string, fn: string, args: any[]): unknown => {
    // 1. pty capability
    if (ns === "pty") {
      if (fn === "write") {
        const chunk = toText(args[0]);
        ptyBuf += chunk;
        options.onPtyWrite?.(chunk);
        return null;
      }
      if (fn === "writeln") {
        const chunk = toText(args[0]) + "\n";
        ptyBuf += chunk;
        options.onPtyWrite?.(chunk);
        return null;
      }
    }

    // 2. fs capability (confined to cwd root!)
    if (ns === "fs") {
      if (fn === "read") {
        const full = resolveConfinedPath(String(args[0]));
        const text = readFileSync(full, "utf8");
        const lines = text.split("\n");
        return { path: String(args[0]), text, lines: lines.length, bytes: Buffer.byteLength(text, "utf8") };
      }
      if (fn === "write") {
        const full = resolveConfinedPath(String(args[0]));
        writeFileSync(full, toText(args[1]), "utf8");
        return { ok: true, path: String(args[0]) };
      }
      if (fn === "edit") {
        const full = resolveConfinedPath(String(args[0]));
        const oldStr = toText(args[1]);
        const newStr = toText(args[2]);
        const src = readFileSync(full, "utf8");
        if (!src.includes(oldStr)) throw new Error(`fs.edit target not found in ${args[0]}`);
        writeFileSync(full, src.replace(oldStr, newStr), "utf8");
        return { ok: true, replaced: 1 };
      }
      if (fn === "list") {
        const full = resolveConfinedPath(String(args[0] ?? "."));
        return readdirSync(full).map((name) => {
          const st = statSync(join(full, name));
          return { name, kind: st.isDirectory() ? "dir" : "file", size: st.size };
        });
      }
    }

    // 3. Pipe verbs & methods
    if (ns === "pipe" || ns === "method" || ns === "builtin") {
      const target = args[0];
      switch (fn) {
        case "lines":
          return toText(target).replace(/\r\n/g, "\n").split("\n").filter((l, i, arr) => !(i === arr.length - 1 && l === ""));
        case "trim":
          return toText(target).trim();
        case "grep": {
          const pat = String(args[1] ?? "");
          const re = new RegExp(pat);
          if (Array.isArray(target)) return target.filter((line) => re.test(toText(line)));
          return toText(target).split("\n").filter((line) => re.test(line));
        }
        case "take":
        case "head": {
          const n = Number(args[1] ?? 10);
          if (Array.isArray(target)) return target.slice(0, n);
          return toText(target).split("\n").slice(0, n).join("\n");
        }
        case "tail": {
          const n = Number(args[1] ?? 10);
          if (Array.isArray(target)) return target.slice(-n);
          return toText(target).split("\n").slice(-n).join("\n");
        }
        case "drop": {
          const n = Number(args[1] ?? 0);
          return Array.isArray(target) ? target.slice(n) : toText(target).slice(n);
        }
        case "len":
          return Array.isArray(target) || typeof target === "string" ? target.length : 0;
        case "json":
          return JSON.parse(toText(target));
        case "has":
          return toText(target).includes(String(args[1] ?? ""));
        case "str":
          return toText(target);
        case "uniq":
          return Array.isArray(target) ? Array.from(new Set(target)) : target;
        case "tally_keys": {
          const keys = target as unknown[];
          const counts = new Map<string, number>();
          for (const k of keys) {
            const ks = String(k);
            counts.set(ks, (counts.get(ks) ?? 0) + 1);
          }
          return Array.from(counts.entries())
            .map(([key, n]) => ({ key, n }))
            .sort((a, b) => b.n - a.n);
        }
      }
    }

    throw new Error(`Unknown host call: ${ns}.${fn}`);
  };

  const mod = new WebAssembly.Module(wasmBytes as BufferSource);
  const inst = new WebAssembly.Instance(mod, { env });
  const exports = inst.exports as unknown as WasmExports;
  wasmMemory = exports.memory;

  const refreshWaiting = () => {
    const cur = stateByName.get(snapshot.state);
    if (!cur || cur.isFinal) {
      snapshot.done = true;
      snapshot.waiting = undefined;
      return;
    }
    snapshot.waiting = {
      events: cur.events,
      timers: cur.timers.map((t, idx) => ({
        id: `__timer_${cur.name}_${idx}__`,
        kind: t.kind,
        durationMs: t.durationMs,
        durationRaw: t.durationRaw,
      })),
    };
  };

  const performTransition = (
    fromState: StateManifestEntry,
    targetId: number,
    args: unknown[],
    viaEvent?: string,
  ) => {
    // 1. Run current state's exit block
    exports.exit_state(fromState.id);
    // 2. Drop state-scoped durable vars on exit
    snapshot.stateVars = {};
    // 3. Commit new state + typed stateArgs
    const next = stateById.get(targetId)!;
    snapshot.transitionSeq++;
    snapshot.state = next.name;
    snapshot.stateArgs = {};
    next.params.forEach((paramName, idx) => {
      snapshot.stateArgs[paramName] = args[idx];
    });
    appendJournal(snapshot.journal, {
      kind: "transition",
      fromState: fromState.name,
      toState: next.name,
      event: viaEvent,
    });

    if (next.isFinal) {
      snapshot.done = true;
      snapshot.output = args.length === 1 ? args[0] : args.length === 0 ? null : snapshot.stateArgs;
      snapshot.waiting = undefined;
      // Still run entry of final state if any
      exports.enter_state(next.id);
      return;
    }

    enterAndSettle(next.name, args);
  };

  const enterAndSettle = (stateName: string, args: unknown[]) => {
    let cur = stateByName.get(stateName)!;
    snapshot.state = cur.name;
    snapshot.stateArgs = {};
    cur.params.forEach((paramName, idx) => {
      snapshot.stateArgs[paramName] = args[idx];
    });

    // Follow immediate active-state transitions until settling in a waiting or final state
    for (let hop = 0; hop < 64; hop++) {
      pendingTransition = null;
      transitionedFlag = false;
      locals.clear();
      if (options.texts) {
        for (const [k, v] of Object.entries(options.texts)) locals.set(k, v);
      }

      exports.enter_state(cur.id);

      if (snapshot.done) return;

      if (pendingTransition) {
        const nextTrans: { targetId: number; args: unknown[] } = pendingTransition;
        pendingTransition = null;
        exports.exit_state(cur.id);
        snapshot.stateVars = {};
        const next = stateById.get(nextTrans.targetId)!;
        snapshot.transitionSeq++;
        snapshot.state = next.name;
        snapshot.stateArgs = {};
        next.params.forEach((p, idx) => {
          snapshot.stateArgs[p] = nextTrans.args[idx];
        });
        appendJournal(snapshot.journal, {
          kind: "transition",
          fromState: cur.name,
          toState: next.name,
        });
        if (next.isFinal) {
          snapshot.done = true;
          snapshot.output =
            nextTrans.args.length === 1
              ? nextTrans.args[0]
              : nextTrans.args.length === 0
                ? null
                : snapshot.stateArgs;
          snapshot.waiting = undefined;
          exports.enter_state(next.id);
          return;
        }
        cur = next;
        continue;
      }

      // Settled in a waiting state!
      refreshWaiting();
      return;
    }
    throw new Error("Exceeded maximum synchronous transition hops (64) — possible infinite transition cycle");
  };

  return {
    exports,
    enterAndSettle,
    performTransition,
    refreshWaiting,
    setCurrentEventArgs: (a: unknown[]) => { currentEventArgs = a; },
    consumePendingTransition: () => {
      const p = pendingTransition;
      pendingTransition = null;
      return p;
    },
    toStepResult: (ok: boolean, refused?: StepResult["refused"]): StepResult => ({
      ok,
      refused,
      snapshot,
      done: snapshot.done,
      output: snapshot.output,
      ptyOutput: ptyBuf,
      fuelUsed,
    }),
  };
}
