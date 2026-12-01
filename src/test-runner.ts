import type { Expr, Program, Stmt } from "./ast.ts";
import { check } from "./checker.ts";
import { emitWasm } from "./wasm-emit.ts";
import { extractDoctests } from "./docgen.ts";
import {
  evalView,
  initMachine,
  stepMachine,
  type HostOptions,
  type ShMockRule,
  type Snapshot,
  type StepResult,
} from "./host.ts";
import { parse } from "./parser.ts";
import { resolveProgramImports } from "./modules.ts";
import { buildPolicyTable, type PolicyTable } from "./policy.ts";

export interface InlineTestOutcome {
  name: string;
  passed: boolean;
  error?: string;
  durationMs: number;
}

export interface InlineTestSuiteResult {
  passed: number;
  failed: number;
  results: InlineTestOutcome[];
}

class TestMachineHandle {
  private wasm: Uint8Array;
  private hostOptions: HostOptions;
  private last: StepResult;

  constructor(wasm: Uint8Array, inputs: Record<string, unknown>, hostOptions: HostOptions) {
    this.wasm = wasm;
    this.hostOptions = hostOptions;
    this.last = initMachine(wasm, inputs, hostOptions);
  }

  get state(): string { return this.last.snapshot.state; }
  get done(): boolean { return this.last.done; }
  get output(): unknown { return this.last.output; }
  get pty(): string { return this.last.ptyOutput; }
  get vars(): Record<string, unknown> { return this.last.snapshot.rootVars; }
  get views(): Record<string, unknown> { return this.last.views ?? {}; }
  get snapshot(): Snapshot { return this.last.snapshot; }
  get invariantsHold(): boolean { return this.last.ok || !this.last.refused; }

  send(eventName: string, args: unknown[] = []): Record<string, unknown> {
    this.last = stepMachine(this.wasm, this.last.snapshot, { name: eventName, args }, this.hostOptions);
    return {
      ok: this.last.ok,
      state: this.last.snapshot.state,
      done: this.last.done,
      output: this.last.output,
      allowed: this.last.refused?.allowedEvents ?? [],
      refused: this.last.refused ?? null,
    };
  }

  advance(durationMs: number): Record<string, unknown> {
    const timers = this.last.snapshot.waiting?.timers ?? [];
    const due = timers.find((t) => t.durationMs <= durationMs);
    if (!due) {
      return { ok: false, fired: null, state: this.last.snapshot.state };
    }
    this.last = stepMachine(this.wasm, this.last.snapshot, { name: due.id, args: [] }, this.hostOptions);
    return { ok: this.last.ok, fired: due.id, state: this.last.snapshot.state };
  }

  evalView(name: string, args: unknown[] = []): unknown {
    return evalView(this.wasm, this.last.snapshot, name, args, this.hostOptions);
  }
}

export function runInlineTests(
  source: string,
  options: { includeDoctests?: boolean; hostOptions?: HostOptions; baseDir?: string; filter?: string; seedOverride?: number } = {},
): InlineTestSuiteResult {
  const parsed = parse(source);
  const prog = options.baseDir ? resolveProgramImports(parsed, { baseDir: options.baseDir }) : parsed;
  const checked = check(prog);
  const errs = checked.diagnostics.filter((d) => d.severity === "error");
  if (errs.length > 0) {
    throw new Error(`Compile errors before running tests:\n${errs.map((e) => e.message).join("\n")}`);
  }

  const compiledMap = new Map<string, Uint8Array>();
  compiledMap.set("__default__", emitWasm(checked));
  for (const m of prog.machines) {
    const sub: Program = {
      ...m.program,
      uses: [...prog.uses, ...m.program.uses],
      policies: [...prog.policies, ...m.program.policies],
      traits: [...prog.traits, ...m.program.traits],
      contracts: [...prog.contracts, ...m.program.contracts],
      fns: [...prog.fns, ...m.program.fns],
      grammars: [...prog.grammars, ...m.program.grammars],
      frames: [...prog.frames, ...m.program.frames],
      machines: prog.machines.filter((other) => other.name !== m.name),
    };
    compiledMap.set(m.name, emitWasm(check(sub)));
  }
  for (const p of prog.protocols) {
    const sub: Program = {
      ...p.program,
      uses: [...prog.uses, ...p.program.uses],
      policies: [...prog.policies, ...p.program.policies],
      traits: [...prog.traits, ...p.program.traits],
      contracts: [...prog.contracts, ...p.program.contracts],
      fns: [...prog.fns, ...p.program.fns],
      grammars: [...prog.grammars, ...p.program.grammars],
      frames: [...prog.frames, ...p.program.frames],
    };
    compiledMap.set(p.name, emitWasm(check(sub)));
  }

  const results: InlineTestOutcome[] = [];
  const policyTable = buildPolicyTable(prog);

  const filterLower = options.filter?.toLowerCase();
  for (const t of prog.tests) {
    if (filterLower && !t.name.toLowerCase().includes(filterLower)) continue;
    const t0 = Date.now();
    try {
      const baseHost: HostOptions = {
        ...(options.hostOptions ?? {}),
        ...(options.seedOverride !== undefined ? { seed: options.seedOverride } : {}),
      };
      executeTestBlock(t.body, compiledMap, policyTable, baseHost, undefined, options.seedOverride);
      results.push({ name: t.name, passed: true, durationMs: Date.now() - t0 });
    } catch (err: any) {
      results.push({
        name: t.name,
        passed: false,
        error: err?.message ?? String(err),
        durationMs: Date.now() - t0,
      });
    }
  }

  if (options.includeDoctests) {
    const doctests = extractDoctests(checked);
    for (const dt of doctests) {
      const t0 = Date.now();
      try {
        const dtAst = parse(dt.source);
        const dtChecked = check(dtAst);
        const dtErrs = dtChecked.diagnostics.filter((d) => d.severity === "error");
        if (dtErrs.length > 0) throw new Error(dtErrs.map((e) => e.message).join("; "));
        const dtWasm = emitWasm(dtChecked);
        initMachine(dtWasm, {}, options.hostOptions ?? {});
        results.push({ name: dt.title, passed: true, durationMs: Date.now() - t0 });
      } catch (err: any) {
        results.push({
          name: dt.title,
          passed: false,
          error: err?.message ?? String(err),
          durationMs: Date.now() - t0,
        });
      }
    }
  }

  return {
    passed: results.filter((r) => r.passed).length,
    failed: results.filter((r) => !r.passed).length,
    results,
  };
}

function executeTestBlock(
  stmts: Stmt[],
  compiledMap: Map<string, Uint8Array>,
  policyTable: PolicyTable,
  baseHostOptions: HostOptions,
  parentEnv?: Map<string, unknown>,
  seedOverride?: number,
): void {
  const env = new Map<string, unknown>(parentEnv);
  const simHostOptions: HostOptions = {
    ...baseHostOptions,
    ...(baseHostOptions.hostFns ? { hostFns: { ...baseHostOptions.hostFns } } : {}),
  };
  let implicitHandle: TestMachineHandle | null = null;
  const ensureImplicitHandle = (): TestMachineHandle => {
    if (!implicitHandle) {
      const wasm = compiledMap.get("__default__");
      if (!wasm) throw new Error("No default machine available for implicit simulate handle");
      implicitHandle = new TestMachineHandle(wasm, {}, { ...simHostOptions });
    }
    return implicitHandle;
  };

  const evalExpr = (expr: Expr, localEnv: Map<string, unknown> = env): any => {
    switch (expr.kind) {
      case "int":
      case "float":
      case "bool":
      case "raw":
      case "bytes":
        return expr.value;
      case "null":
        return null;
      case "string":
        return expr.parts.map((p) => (p.kind === "text" ? p.value : String(evalExpr(p.expr, localEnv)))).join("");
      case "ident":
        if (localEnv.has(expr.name)) return localEnv.get(expr.name);
        if (expr.name === "state" && implicitHandle) return implicitHandle.state;
        if (expr.name === "done" && implicitHandle) return implicitHandle.done;
        if (expr.name === "invariantsHold") return implicitHandle ? implicitHandle.invariantsHold : true;
        return expr.name;
      case "list":
        return expr.items.map((it) => evalExpr(it, localEnv));
      case "record": {
        const obj: Record<string, unknown> = {};
        for (const ent of expr.entries) obj[ent.key] = evalExpr(ent.value, localEnv);
        return obj;
      }
      case "prop": {
        const obj = evalExpr(expr.object, localEnv);
        if (obj == null) return undefined;
        if (obj instanceof TestMachineHandle && !(expr.prop in obj) && obj.views && expr.prop in obj.views) {
          return obj.views[expr.prop];
        }
        if (expr.prop === "len" && (Array.isArray(obj) || typeof obj === "string")) return obj.length;
        return obj[expr.prop];
      }
      case "index": {
        const obj = evalExpr(expr.object, localEnv);
        const idx = evalExpr(expr.index, localEnv);
        return obj?.[idx];
      }
      case "unary": {
        const v = evalExpr(expr.expr, localEnv);
        return expr.op === "!" ? !v : -v;
      }
      case "ternary":
        return evalExpr(expr.cond, localEnv) ? evalExpr(expr.thenExpr, localEnv) : evalExpr(expr.elseExpr, localEnv);
      case "binary": {
        if (expr.op === "&&") return Boolean(evalExpr(expr.left, localEnv)) && Boolean(evalExpr(expr.right, localEnv));
        if (expr.op === "||") return Boolean(evalExpr(expr.left, localEnv)) || Boolean(evalExpr(expr.right, localEnv));
        const a = evalExpr(expr.left, localEnv);
        const b = evalExpr(expr.right, localEnv);
        switch (expr.op) {
          case "+": return a + b;
          case "-": return a - b;
          case "*": return a * b;
          case "/": return a / b;
          case "%": return a % b;
          case "==": return a === b;
          case "!=": return a !== b;
          case "<": return a < b;
          case "<=": return a <= b;
          case ">": return a > b;
          case ">=": return a >= b;
          case "??": return a ?? b;
          default: throw new Error(`Unsupported binary op '${expr.op}' in test`);
        }
      }
      case "start": {
        const wasm = compiledMap.get(expr.target ?? "__default__");
        if (!wasm) throw new Error(`Unknown test target machine '${expr.target}'`);
        const inputs = expr.inputs ? (evalExpr(expr.inputs, localEnv) as Record<string, unknown>) : {};
        const opts: HostOptions = { ...simHostOptions };
        if (expr.underContexts) {
          for (const ctx of expr.underContexts) {
            for (const ent of policyTable.resolveRef(ctx)) {
              if (ent.kind === "flags") {
                const flagObj: Record<string, unknown> = { ...((opts.flags as Record<string, unknown>) ?? {}) };
                for (const [k, v] of Object.entries(ent.args)) flagObj[k] = evalExpr(v.value, localEnv);
                opts.flags = flagObj;
              } else if (ent.kind === "seed") {
                const s = ent.args._value ?? ent.args.seed;
                if (s) opts.seed = Number(evalExpr(s.value, localEnv));
              }
            }
          }
        }
        if (expr.withOpts) {
          for (const ent of expr.withOpts) {
            const val = evalExpr(ent.value, localEnv);
            if (ent.key === "flags") opts.flags = val;
            else if (ent.key === "secrets") opts.secrets = val;
            else if (ent.key === "sh") opts.shMocks = val as Record<string, ShMockRule | ShMockRule[]>;
          }
        }
        const h = new TestMachineHandle(wasm, inputs, opts);
        implicitHandle = h;
        return h;
      }
      case "call": {
        if (expr.callee.kind === "start") {
          return evalExpr(expr.callee, localEnv);
        }
        if (expr.callee.kind === "ident" && (expr.callee.name === "start" || expr.callee.name === "spawn")) {
          let targetName = "__default__";
          let inputs: Record<string, unknown> = {};
          if (expr.args.length === 1) {
            if (expr.args[0].kind === "ident" && compiledMap.has(expr.args[0].name)) {
              targetName = expr.args[0].name;
            } else {
              const v = evalExpr(expr.args[0], localEnv);
              if (typeof v === "string" && compiledMap.has(v)) targetName = v;
              else if (v && typeof v === "object") inputs = v as Record<string, unknown>;
            }
          } else if (expr.args.length >= 2) {
            targetName = expr.args[0].kind === "ident" ? expr.args[0].name : String(evalExpr(expr.args[0], localEnv));
            const v = evalExpr(expr.args[1], localEnv);
            if (v && typeof v === "object") inputs = v as Record<string, unknown>;
          }
          const wasm = compiledMap.get(targetName);
          if (!wasm) throw new Error(`Unknown test target machine '${targetName}'`);
          const h = new TestMachineHandle(wasm, inputs, { ...simHostOptions });
          implicitHandle = h;
          return h;
        }
        if (expr.callee.kind === "ident" && expr.callee.name === "send") {
          const h = ensureImplicitHandle();
          const evArg = expr.args[0];
          if (evArg.kind === "call" && evArg.callee.kind === "ident") {
            return h.send(evArg.callee.name, evArg.args.map((a) => evalExpr(a, localEnv)));
          }
          const evName = evArg.kind === "ident" && !localEnv.has(evArg.name) ? evArg.name : String(evalExpr(evArg, localEnv));
          return h.send(evName, expr.args.slice(1).map((a) => evalExpr(a, localEnv)));
        }
        if (expr.callee.kind === "ident" && expr.callee.name === "advance") {
          return ensureImplicitHandle().advance(Number(evalExpr(expr.args[0], localEnv)));
        }
        if (expr.callee.kind === "ident" && implicitHandle) {
          return implicitHandle.evalView(expr.callee.name, expr.args.map((a) => evalExpr(a, localEnv)));
        }
        if (expr.callee.kind === "prop") {
          const target = evalExpr(expr.callee.object, localEnv);
          const method = expr.callee.prop;
          if (target instanceof TestMachineHandle) {
            if (method === "advance") {
              return target.advance(Number(evalExpr(expr.args[0], localEnv)));
            }
            if (method === "send") {
              const extractDottedEvent = (e: Expr): { name: string; root: string } | null => {
                if (e.kind === "ident") return { name: e.name, root: e.name };
                if (e.kind === "prop") {
                  const base = extractDottedEvent(e.object);
                  return base ? { name: `${base.name}.${e.prop}`, root: base.root } : null;
                }
                return null;
              };
              const evArg = expr.args[0];
              if (evArg.kind === "call") {
                const dotted = extractDottedEvent(evArg.callee);
                if (dotted && !localEnv.has(dotted.root)) {
                  return target.send(dotted.name, evArg.args.map((a) => evalExpr(a, localEnv)));
                }
              }
              const dotted = extractDottedEvent(evArg);
              if (dotted && !localEnv.has(dotted.root)) {
                return target.send(dotted.name, expr.args.slice(1).map((a) => evalExpr(a, localEnv)));
              }
              return target.send(String(evalExpr(evArg, localEnv)), expr.args.slice(1).map((a) => evalExpr(a, localEnv)));
            }
            // Parameterized (or 0-arg) read-only view call: `run.qty("tea")`
            return target.evalView(method, expr.args.map((a) => evalExpr(a, localEnv)));
          }
          if (Array.isArray(target) && method === "has") {
            return target.includes(evalExpr(expr.args[0], localEnv));
          }
          if (typeof target === "string" && method === "has") {
            return target.includes(String(evalExpr(expr.args[0], localEnv)));
          }
        }
        throw new Error(`Unsupported call in test block at ${expr.span.line}:${expr.span.col}`);
      }
      default:
        throw new Error(`Unsupported expr '${expr.kind}' in test block`);
    }
  };

  for (const st of stmts) {
    if (st.kind === "var") {
      env.set(st.decl.name, evalExpr(st.decl.init));
    } else if (st.kind === "assign") {
      env.set(st.name, evalExpr(st.value));
    } else if (st.kind === "mock") {
      const invokeMock = (callArgs: unknown[]) => {
        const mEnv = new Map(env);
        for (let i = 0; i < st.params.length; i++) mEnv.set(st.params[i], callArgs[i]);
        return evalExpr(st.body, mEnv);
      };
      if (st.target === "clock.now") {
        if (simHostOptions.allow) simHostOptions.allow = Array.from(new Set([...simHostOptions.allow, "clock"]));
        simHostOptions.clockNow = () => Number(invokeMock([]));
      } else if (st.target === "fs.read") {
        if (simHostOptions.allow) simHostOptions.allow = Array.from(new Set([...simHostOptions.allow, "fs"]));
        const baseVf = simHostOptions.virtualFiles ?? {};
        simHostOptions.virtualFiles = new Proxy(baseVf, {
          has: (_t, prop) => typeof prop === "string",
          getOwnPropertyDescriptor: (_t, prop) =>
            typeof prop === "string"
              ? { configurable: true, enumerable: true, value: String(invokeMock([prop])) }
              : undefined,
          get: (_t, prop) => (typeof prop === "string" ? String(invokeMock([prop])) : undefined),
        });
      } else if (st.target === "web.get" || st.target === "web.post" || st.target === "web.request") {
        if (simHostOptions.allow) simHostOptions.allow = Array.from(new Set([...simHostOptions.allow, "web"]));
        const baseWm = simHostOptions.webMocks ?? {};
        simHostOptions.webMocks = new Proxy(baseWm, {
          has: (_t, prop) => typeof prop === "string",
          getOwnPropertyDescriptor: (_t, prop) => {
            if (typeof prop !== "string") return undefined;
            const res = invokeMock([prop]);
            const val = typeof res === "string" ? { status: 200, body: res } : res;
            return { configurable: true, enumerable: true, value: val };
          },
          get: (_t, prop) => {
            if (typeof prop !== "string") return undefined;
            const res = invokeMock([prop]);
            if (typeof res === "string") return { status: 200, body: res };
            return res;
          },
        });
      } else {
        simHostOptions.hostFns = {
          ...(simHostOptions.hostFns ?? {}),
          [st.target]: (...args: unknown[]) => invokeMock(args),
        };
      }
    } else if (st.kind === "simulate") {
      const childOpts: HostOptions = {
        ...simHostOptions,
        ...(simHostOptions.hostFns ? { hostFns: { ...simHostOptions.hostFns } } : {}),
        seed: seedOverride !== undefined ? seedOverride : (st.seed ? Number(evalExpr(st.seed)) : (simHostOptions.seed ?? 0)),
      };
      executeTestBlock(st.body, compiledMap, policyTable, childOpts, env, seedOverride);
    } else if (st.kind === "assert") {
      const ok = evalExpr(st.cond);
      if (!ok) {
        const msg = st.message ? String(evalExpr(st.message)) : `Assertion failed at line ${st.span.line}`;
        throw new Error(msg);
      }
    } else if (st.kind === "expr") {
      evalExpr(st.expr);
    }
  }
}
