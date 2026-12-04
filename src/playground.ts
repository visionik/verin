import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "./parser.ts";
import { resolveProgramImports } from "./modules.ts";
import { check } from "./checker.ts";
import { emitWasm } from "./wasm-emit.ts";
import { toMermaid } from "./diagram.ts";
import { FlowRunner, flowToMermaid } from "./flow.ts";
import { LspServer } from "./lsp.ts";
import { formatVerin } from "./fmt.ts";
import { runInlineTests } from "./test-runner.ts";
import { verifyWasm, formatVerifyExplanation, emitSmtLib } from "./verify.ts";
import { benchmarkVerin, formatBenchReport } from "./bench.ts";
import { traceExecution, formatTraceTimeline } from "./trace.ts";
import { emitLean4, emitTlaPlus } from "./formal-emit.ts";
import { generateTypeScriptBindings } from "./bindgen.ts";
import {
  initMachine,
  stepMachine,
  readManifest,
  type HostOptions,
  type Snapshot,
} from "./host.ts";

export interface PlaygroundExample {
  id: string;
  title: string;
  badge: string;
  description: string;
  source: string;
}

export const PLAYGROUND_EXAMPLES: PlaygroundExample[] = [
  {
    id: "cart-views",
    title: "Shopping Cart (Views + Inline Tests)",
    badge: "Statechart + Tests",
    description: "Read-only compiled `view` properties, safety invariants, and editable inline `test` blocks.",
    source: `/// Stateful cart with live WASM views, safety invariant, and editable tests.
use pty

var items = []
var discount = 0

view count: int = items.len
view subtotal: int = items |> sum("price")
view total: int = subtotal - discount

invariant total >= 0

state open {
  on add_item(name: str, price: int) {
    if price > 0 {
      items = [...items, { name: name, price: price }]
      pty.write("Added " + name + " ($" + str(price) + ")\\n")
    }
  }
  on apply_discount(amount: int) {
    if amount >= 0 && amount <= subtotal {
      discount = amount
    }
  }
  on checkout -> paid({ count: count, total: total })
  on cancel   -> cancelled
  after 24h   -> expired
}

final state paid(receipt)
final state cancelled
final state expired

test "adds items, applies discount, and checks out" {
  run = start
  assert run.state == "open"
  assert run.count == 0
  run.send(add_item("Coffee", 6))
  run.send(add_item("Bagel", 4))
  assert run.count == 2
  assert run.subtotal == 10
  run.send(apply_discount(2))
  assert run.total == 8
  run.send(checkout)
  assert run.done
  assert run.state == "paid"
  assert run.output.total == 8
}

test "expires automatically after 24h on virtual clock" {
  run = start
  run.advance(24h)
  assert run.done
  assert run.state == "expired"
}
`,
  },
  {
    id: "verified-deploy",
    title: "Verified Durable Deploy (Safety + Liveness)",
    badge: "Model Checker",
    description: "Click Verify to exhaustively prove invariants & liveness — or delete `approved = true` to see the shortest counterexample!",
    source: `/// Production deploy with approval gate, invariants, liveness, and durable retry.
policy deployRetry = retry(after: 5s, backoff: 2x, cap: 1m, max: 3)

var approved = false
var attempts = 0

// Try commenting out 'approved = true' below and clicking Verify!
invariant !(inState(live) && !approved)
ensure attempts <= 4
eventually inState(live) || inState(aborted) || inState(timed_out)

state pending {
  on approve {
    approved = true
    -> deploying
  }
  on reject -> aborted
  after 48h -> timed_out
}

state deploying {
  attempts = attempts + 1
  on deploy_ok   -> live
  on deploy_fail -> retrying
}

state retrying {
  retry under deployRetry -> aborted
}

final state live
final state aborted
final state timed_out

test "happy path reaches live" {
  run = start
  run.send(approve)
  assert run.state == "deploying"
  run.send(deploy_ok)
  assert run.done
  assert run.state == "live"
}

test "timed out after 48h without approval" {
  run = start
  run.advance(48h)
  assert run.done
  assert run.state == "timed_out"
}
`,
  },
  {
    id: "hierarchical-traits",
    title: "Hierarchical `run` + `trait`/`has`",
    badge: "Actor OOP",
    description: "Compile-time `trait` composition (`Cancellable` + `Pausable` history) and durable sub-machine delegation.",
    source: `/// Compose traits and delegate a durable child statechart into one .wasm.
trait Cancellable {
  on cancel(why: str) -> cancelled(why)
  final state cancelled(why: str)
}

trait Pausable {
  var paused_count = 0
  on pause {
    paused_count = paused_count + 1
    -> paused
  }
  state paused {
    on resume -> __prev__
  }
}

machine HumanApproval(channel: str) {
  state waiting {
    on approve(by: str) -> approved(by)
    on reject(why: str) -> rejected(why)
    after 24h           -> expired
  }
  final state approved(by: str)
  final state rejected(why: str)
  final state expired
}

machine Release {
  has Cancellable
  has Pausable

  var approver = ""

  state review {
    run HumanApproval("#releases") {
      on approved(by) {
        approver = by
        -> deployed(by)
      }
      on rejected(why) -> aborted(why)
      on expired       -> aborted("approval timed out")
    }
  }

  final state deployed(by: str)
  final state aborted(why: str)
}

test "pauses, resumes history, and completes child approval" {
  run = start Release
  run.send(pause)
  assert run.state == "paused"
  run.send(resume)
  run.send(approve("alice"))
  assert run.done
  assert run.state == "deployed"
  assert run.output == "alice"
}

test "parent cancel interrupts child approval cleanly" {
  run = start Release
  run.send(cancel("hotfix superseded"))
  assert run.done
  assert run.state == "cancelled"
}
`,
  },
  {
    id: "abnf-http",
    title: "Zero-CRLF HTTP/1.1 ABNF Codec",
    badge: "ABNF Grammar",
    description: "RFC 5234 ABNF grammar compiled directly into WASM pipes with `parse.prefix` and `crlf()`.",
    source: `/// Pure WASM HTTP/1.1 parser & responder using RFC 5234 ABNF.
grammar HttpLine : abnf <<<abnf
  req-line = method SP path SP "HTTP/1.1" CRLF
  method   = "GET" / "POST"
  path     = "/" *(ALPHA / DIGIT / "/" / "-" / "_" / ".")
abnf>>>

fn format_response(status: str, body: str): str {
  <<<$http
    HTTP/1.1 \${status}
    Content-Type: text/plain
    Content-Length: \${body.byteLen}
  http>>> |> crlf(body)
}

var last_path = ""
var last_response = ""

state ready {
  on recv(raw: str) {
    parsed = raw |> parse.prefix(HttpLine)
    if !parsed.ok {
      last_response = format_response("400 Bad Request", "invalid request line")
      -> closed
    }
    last_path = parsed.path
    reply = match last_path {
      "/health" => format_response("200 OK", "ok")
      "/hello"  => format_response("200 OK", "hello from Verin WASM!")
      _         => format_response("404 Not Found", "not found: " + last_path)
    }
    last_response = reply
    -> served(reply)
  }
}

final state served(response)
final state closed

test "parses GET /health via ABNF and returns 200 OK" {
  run = start
  run.send(recv("GET /health HTTP/1.1\\r\\n"))
  assert run.done
  assert run.state == "served"
  assert run.vars.last_path == "/health"
}

test "rejects malformed request line with 400" {
  run = start
  run.send(recv("INVALID\\r\\n"))
  assert run.done
  assert run.state == "closed"
}
`,
  },
  {
    id: "agent-pipeline",
    title: "Agent Pipeline (`under` + `fn ?` + `try`)",
    badge: "Data + Safety",
    description: "Scoped `policy`/`under`, ergonomic `fn` `?` error propagation, `try { ... }`, and structured pipe verbs.",
    source: `/// Safe agent log triage using policy/under, fn ? propagation, and structured pipes.
use fs

policy safeRead = budget(fuel: 50000, calls: 20), caps(fs: "ro")

fn parse_budget_limit(raw: str): int {
  n = int(raw)?
  if n <= 0 { fail("limit must be positive") }
  return n
}

fn safe_limit(raw: str): int {
  res = try { parse_budget_limit(raw) }
  if res.ok { return res.value }
  return 2
}

var report = null

state analyze {
  under safeRead {
    rows = fs.read("logs.json")?.text |> json
    limit = safe_limit("2")
    top = rows
      |> where(.ms >= 100)
      |> sort(-.ms)
      |> take(limit)
      |> select("service", "ms")
    total_ms = top |> sum("ms")
    report = { slowest: top, total_ms: total_ms, counts: rows |> tally("service") }
  }
  -> done(report)
}

final state done(summary)

test "filters, sorts, and aggregates slow log entries" {
  run = start
  assert run.done
  assert run.state == "done"
  assert run.output.slowest.len == 2
  assert run.output.total_ms == 890
}
`,
  },
  {
    id: "polymorphic-flow",
    title: "Polymorphic `contract` + `flow`",
    badge: "Multi-Actor Flow",
    description: "Typed behavioral `contract` checking and multi-machine FBP wiring with channel backpressure policies.",
    source: `/// Typed PaymentGateway contract + polymorphic Checkout flow.
policy fastQueue = channel(buffer: 16, overflow: "block")
policy lossyLog  = channel(buffer: 8, overflow: "drop_oldest")

contract PaymentGateway {
  accepts charge(amount: int)
  emits   charged(tx: str)
}

machine StripeGateway : PaymentGateway {
  state ready {
    on charge(amount: int) {
      emit charged("stripe_" + str(amount))
    }
  }
}

machine OrderService {
  state idle {
    on submit(amount: int) {
      emit pay(amount)
      -> awaiting_payment
    }
  }
  state awaiting_payment {
    on confirmed(tx: str) -> paid(tx)
  }
  final state paid(tx: str)
}

machine AuditLog {
  var count = 0
  state listening {
    on record(tx: str) {
      count = count + 1
    }
  }
}

flow Checkout(gw: PaymentGateway = StripeGateway()) {
  orders = OrderService()
  audit  = AuditLog()

  orders.pay    feeds   gw.charge    under fastQueue
  gw.charged    feeds   orders.confirmed under fastQueue
  gw.charged    informs audit.record under lossyLog
}
`,
  },
  {
    id: "v03-parallel-views",
    title: "v0.3 Showcase (`parallel` + Views + List Match)",
    badge: "v0.3 Concurrency",
    description: "Harel `parallel` regions, state-level durable `under`, parameterized `view`s, and list match destructuring.",
    source: `/// v0.3 Showcase: parallel Harel regions, parameterized views, list destructuring, and state-level under.
policy fanout = budget(fuel: 100000, calls: 20)

var cancelled_notes = []
var stock = { tea: 10, coffee: 4 }

view qty(sku: str): int = stock[sku] ?? 0
view can_ship(sku: str, n: int): bool = n > 0 && qty(sku) >= n

fn summarize_tags(tags: list): str {
  return match tags {
    []              => "none"
    [only]          => only
    [head, ...rest] => head + " (+" + str(rest.len) + " more)"
  }
}

state preflight under fanout {
  parallel {
    sec {
      state scanning {
        on sec_ok(score: int) -> passed(score)
        on sec_fail(why: str) -> failed(why)
        exit { cancelled_notes = [...cancelled_notes, "sec_exit"] }
      }
      final state passed(score: int)
      final state failed(why: str)
    }
    qa {
      state testing {
        on qa_ok(summary: str) -> passed(summary)
        on qa_fail(why: str)   -> failed(why)
        exit { cancelled_notes = [...cancelled_notes, "qa_exit"] }
      }
      final state passed(summary: str)
      final state failed(why: str)
    }
  } {
    on all_done(sec_score, qa_summary) -> ready({ score: sec_score, qa: qa_summary, tags: summarize_tags(["v0.3", "wasm", "verified"]) })
    on any_failed(who, err)            -> aborted(who + ": " + err)
    after 15m                          -> timed_out
  }
}

final state ready(report)
final state aborted(reason)
final state timed_out

test "parallel joins regardless of branch completion order" {
  run = start
  assert run.qty("tea") == 10
  assert run.can_ship("coffee", 4) == true
  assert run.can_ship("coffee", 5) == false

  run.send(qa_ok("75/75 green"))
  assert !run.done
  run.send(sec_ok(99))
  assert run.done
  assert run.state == "ready"
  assert run.output.score == 99
  assert run.output.tags == "v0.3 (+2 more)"
}

test "parallel failure cancels sibling branch cleanly" {
  run = start
  run.send(sec_fail("CVE-9999"))
  assert run.done
  assert run.state == "aborted"
  assert run.output == "sec: CVE-9999"
}
`,
  },
  {
    id: "scxml-bitset",
    title: "v0.6.0: W3C SCXML Hierarchy + Packed Bitset",
    badge: "SCXML + Bitset",
    description: "Nested compound states, shallow/deep history, eventless `always`, FIFO `raise`, `on err.*`, compound `final` payloads, and packed `bitset`.",
    source: `/// Verin v0.6.0: W3C SCXML Hierarchical Release Orchestrator + Packed \`bitset\`
bitset GateFlags : u8 { built, tested, signed, notified }

var flags = GateFlags {}
var errors = 0
var pauses = 0
var lastErr = ""

view status(): record = { flagsRaw: flags.raw(), allPassed: flags.all(), errors: errors, pauses: pauses, lastErr: lastErr }

invariant errors >= 0 && errors <= 3
invariant !(in(live) && !flags.all())
eventually in(live) || in(aborted)

initial state pipeline {
  invariant !flags.notified || flags.signed
  history -> build

  initial state build {
    on build_ok { flags.built = true } -> verify
    on build_fail(msg: str) { raise err.build(msg) }
  }

  state verify {
    on checks_ok { flags.tested = true; flags.signed = true; flags.notified = true }
    on net_flake(msg: str) { raise err.net(msg) }
    always when flags.all() -> ready("v0.6.0")
  }

  final state ready(pkg: str)

  on err.*(msg: str) {
    errors += 1
    lastErr = msg
    if errors >= 3 { -> aborted("too_many_errors") }
  }
  on pause when pauses < 2 { pauses += 1 } -> paused
  on cancel, abort -> aborted("cancelled")
  on done(pkg: str) -> live(pkg)
}

state paused {
  on resume, retry -> pipeline.history
  on cancel -> aborted("cancelled_while_paused")
  after 24h -> aborted("paused_timeout")
}

final state live(pkg: str)
final state aborted(reason: str)

test "hierarchical SCXML pipeline with bitset, raise err.*, history, and final payload" {
  run = start
  assert run.state == "pipeline.build"
  run.send(build_fail("lint"))
  assert run.status.errors == 1
  run.send(build_ok)
  assert run.state == "pipeline.verify"
  run.send(pause)
  run.send(resume)
  assert run.state == "pipeline.verify"
  run.send(checks_ok)
  assert run.done
  assert run.state == "live"
  assert run.output == "v0.6.0"
  assert run.status.flagsRaw == 15
}
`,
  },
];

export interface PlaygroundServerOptions {
  port?: number;
  host?: string;
  baseDir?: string;
}

export interface PlaygroundServerHandle {
  url: string;
  host: string;
  port: number;
  close(): Promise<void>;
}

function readJsonBody(req: IncomingMessage, maxBytes = 512 * 1024): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e: any) {
        reject(new Error(`Invalid JSON body: ${e?.message ?? e}`));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function createSandboxDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "verin-pg-"));
  const sampleLogs = [
    { service: "api", ms: 42, ok: true },
    { service: "db", ms: 540, ok: true },
    { service: "api", ms: 350, ok: false },
    { service: "auth", ms: 120, ok: true },
    { service: "db", ms: 85, ok: true },
  ];
  writeFileSync(join(dir, "logs.json"), JSON.stringify(sampleLogs, null, 2) + "\n", "utf8");
  writeFileSync(
    join(dir, "logs.jsonl"),
    sampleLogs.map((r) => JSON.stringify(r)).join("\n") + "\n",
    "utf8",
  );
  writeFileSync(
    join(dir, "notes.txt"),
    "Verin v0.6.0 sandbox workspace\nTry editing code & inline tests!\n",
    "utf8",
  );
  return dir;
}

function makeSafeHostOptions(sandboxDir: string): HostOptions {
  return {
    cwd: sandboxDir,
    fuelLimit: 500_000,
    maxHostCalls: 200,
    shMocks: {},
  };
}

function extractBitsetVarMeta(manifest: ReturnType<typeof readManifest> | null): {
  bitsets: Record<string, Array<{ name: string; mask: number }>>;
  varBitsets: Record<string, string>;
} {
  const bitsets: Record<string, Array<{ name: string; mask: number }>> = {};
  const varBitsets: Record<string, string> = {};
  if (!manifest?.bitsets?.length) return { bitsets, varBitsets };
  for (const bs of manifest.bitsets) {
    bitsets[bs.name] = bs.flags.map((f) => ({ name: f.name, mask: f.mask }));
  }
  for (const v of manifest.vars ?? []) {
    if (v.typeName && bitsets[v.typeName]) {
      varBitsets[v.name] = v.typeName;
    }
  }
  return { bitsets, varBitsets };
}

function compileSourceForPlayground(source: string, baseDir: string) {
  const ast = resolveProgramImports(parse(source), { baseDir });
  const checked = check(ast);
  const errors = checked.diagnostics.filter((d) => d.severity === "error");
  if (errors.length > 0) {
    const err = new Error(errors.map((e) => e.message).join("\n"));
    (err as any).diagnostics = checked.diagnostics;
    throw err;
  }
  const isFlow = ast.flows.length > 0;
  const mermaid = isFlow ? flowToMermaid(ast.flows[0]) : toMermaid(checked);
  const wasm = isFlow ? new Uint8Array(0) : emitWasm(checked);
  const manifest = isFlow ? null : readManifest(wasm);
  return { ast, checked, wasm, mermaid, manifest, isFlow };
}

function analyzeWithLsp(source: string, baseDir: string) {
  const lsp = new LspServer();
  const uri = "file:///playground/main.verin";
  lsp.handleMessage({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: { textDocument: { uri, languageId: "verin", version: 1, text: source } },
  });
  const notes = lsp.drainNotifications();
  const diagNote = notes.find((n) => n.method === "textDocument/publishDiagnostics");
  const diagnostics = diagNote?.params?.diagnostics ?? [];

  let mermaid = "";
  let wasmBytes = 0;
  let manifest: unknown = null;
  let isFlow = false;
  let hasTests = false;
  let inputs: Array<{ name: string; type: string; hasDefault: boolean }> = [];

  try {
    const compiled = compileSourceForPlayground(source, baseDir);
    mermaid = compiled.mermaid;
    wasmBytes = compiled.wasm.byteLength;
    manifest = compiled.manifest;
    isFlow = compiled.isFlow;
    hasTests = compiled.ast.tests.length > 0;
    inputs = compiled.ast.inputs.map((i) => ({
      name: i.name,
      type: i.type,
      hasDefault: i.defaultExpr !== undefined,
    }));
  } catch {
    // Diagnostics already captured via LspServer
  }

  return { diagnostics, mermaid, wasmBytes, manifest, isFlow, hasTests, inputs };
}

export async function startPlaygroundServer(
  options: PlaygroundServerOptions = {},
): Promise<PlaygroundServerHandle> {
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 4173;
  const baseDir = options.baseDir ?? process.cwd();
  const sandboxDir = createSandboxDir();

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${host}`);
      const path = url.pathname;

      if (req.method === "GET" && path === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(PLAYGROUND_HTML);
        return;
      }

      if (req.method === "GET" && path === "/api/examples") {
        sendJson(res, 200, { examples: PLAYGROUND_EXAMPLES });
        return;
      }

      if (req.method === "POST" && path === "/api/lsp/analyze") {
        const body = await readJsonBody(req);
        const source = typeof body.source === "string" ? body.source : "";
        sendJson(res, 200, analyzeWithLsp(source, baseDir));
        return;
      }

      if (req.method === "POST" && path === "/api/lsp/complete") {
        const body = await readJsonBody(req);
        const source = typeof body.source === "string" ? body.source : "";
        const line = Number(body.line ?? 0);
        const character = Number(body.character ?? 0);
        const lsp = new LspServer();
        const uri = "file:///playground/main.verin";
        lsp.handleMessage({
          jsonrpc: "2.0",
          method: "textDocument/didOpen",
          params: { textDocument: { uri, languageId: "verin", version: 1, text: source } },
        });
        lsp.drainNotifications();
        const resp = lsp.handleMessage({
          jsonrpc: "2.0",
          id: 1,
          method: "textDocument/completion",
          params: { textDocument: { uri }, position: { line, character } },
        });
        const items = Array.isArray(resp?.result) ? resp.result : (resp?.result?.items ?? []);
        sendJson(res, 200, { items });
        return;
      }

      if (req.method === "POST" && path === "/api/lsp/hover") {
        const body = await readJsonBody(req);
        const source = typeof body.source === "string" ? body.source : "";
        const line = Number(body.line ?? 0);
        const character = Number(body.character ?? 0);
        const lsp = new LspServer();
        const uri = "file:///playground/main.verin";
        lsp.handleMessage({
          jsonrpc: "2.0",
          method: "textDocument/didOpen",
          params: { textDocument: { uri, languageId: "verin", version: 1, text: source } },
        });
        lsp.drainNotifications();
        const resp = lsp.handleMessage({
          jsonrpc: "2.0",
          id: 1,
          method: "textDocument/hover",
          params: { textDocument: { uri }, position: { line, character } },
        });
        sendJson(res, 200, { contents: resp?.result?.contents?.value ?? null });
        return;
      }

      if (req.method === "POST" && path === "/api/lsp/codeAction") {
        const body = await readJsonBody(req);
        const source = typeof body.source === "string" ? body.source : "";
        const startLine = Number(body.startLine ?? 0);
        const endLine = Number(body.endLine ?? source.split("\n").length);
        const lsp = new LspServer();
        const uri = "file:///playground/main.verin";
        lsp.handleMessage({
          jsonrpc: "2.0",
          method: "textDocument/didOpen",
          params: { textDocument: { uri, languageId: "verin", version: 1, text: source } },
        });
        lsp.drainNotifications();
        const resp = lsp.handleMessage({
          jsonrpc: "2.0",
          id: 1,
          method: "textDocument/codeAction",
          params: {
            textDocument: { uri },
            range: { start: { line: startLine, character: 0 }, end: { line: endLine, character: 0 } },
          },
        });
        sendJson(res, 200, { actions: Array.isArray(resp?.result) ? resp.result : [] });
        return;
      }

      if (req.method === "POST" && path === "/api/fmt") {
        const body = await readJsonBody(req);
        const source = typeof body.source === "string" ? body.source : "";
        sendJson(res, 200, { formatted: formatVerin(source) });
        return;
      }

      if (req.method === "POST" && path === "/api/init") {
        const body = await readJsonBody(req);
        const source = typeof body.source === "string" ? body.source : "";
        const inputs = body.inputs && typeof body.inputs === "object" ? body.inputs : {};
        const compiled = compileSourceForPlayground(source, baseDir);
        if (compiled.isFlow) {
          const runner = new FlowRunner(compiled.ast);
          sendJson(res, 200, {
            ok: true,
            isFlow: true,
            mermaid: compiled.mermaid,
            wasmBytes: 0,
            flowSummary: runner.summary(),
          });
          return;
        }
        const hostOpts = makeSafeHostOptions(sandboxDir);
        const step = initMachine(compiled.wasm, inputs, hostOpts);
        const bsMeta = extractBitsetVarMeta(compiled.manifest);
        sendJson(res, 200, {
          ok: step.ok,
          isFlow: false,
          mermaid: compiled.mermaid,
          wasmBytes: compiled.wasm.byteLength,
          snapshot: step.snapshot,
          views: step.views ?? {},
          bitsets: bsMeta.bitsets,
          varBitsets: bsMeta.varBitsets,
          emits: step.emits,
          ptyOutput: step.ptyOutput,
          output: step.output,
          done: step.done,
          refused: step.refused ?? null,
        });
        return;
      }

      if (req.method === "POST" && path === "/api/step") {
        const body = await readJsonBody(req);
        const source = typeof body.source === "string" ? body.source : "";
        const compiled = compileSourceForPlayground(source, baseDir);
        if (compiled.isFlow) {
          const runner = new FlowRunner(compiled.ast);
          const events = Array.isArray(body.flowEvents) ? body.flowEvents : [];
          for (const ev of events) {
            if (ev?.node && ev?.name) {
              runner.send(String(ev.node), {
                name: String(ev.name),
                args: Array.isArray(ev.args) ? ev.args : [],
              });
            }
          }
          sendJson(res, 200, {
            ok: true,
            isFlow: true,
            flowSummary: runner.summary(),
          });
          return;
        }
        const snapshot = body.snapshot as Snapshot;
        const ev = body.event as { name: string; args?: unknown[] };
        if (!snapshot || !ev?.name) {
          sendJson(res, 400, { ok: false, error: "Missing snapshot or event.name" });
          return;
        }
        const hostOpts = makeSafeHostOptions(sandboxDir);
        const step = stepMachine(
          compiled.wasm,
          snapshot,
          { name: String(ev.name), args: Array.isArray(ev.args) ? ev.args : [] },
          hostOpts,
        );
        const bsMeta = extractBitsetVarMeta(compiled.manifest);
        sendJson(res, 200, {
          ok: step.ok,
          isFlow: false,
          snapshot: step.snapshot,
          views: step.views ?? {},
          bitsets: bsMeta.bitsets,
          varBitsets: bsMeta.varBitsets,
          emits: step.emits,
          ptyOutput: step.ptyOutput,
          output: step.output,
          done: step.done,
          refused: step.refused ?? null,
        });
        return;
      }

      if (req.method === "POST" && path === "/api/test") {
        const body = await readJsonBody(req);
        const source = typeof body.source === "string" ? body.source : "";
        const includeDoctests = Boolean(body.includeDoctests ?? true);
        const hostOpts = makeSafeHostOptions(sandboxDir);
        const result = runInlineTests(source, {
          includeDoctests,
          baseDir,
          hostOptions: hostOpts,
        });
        sendJson(res, 200, { ok: result.failed === 0, ...result });
        return;
      }

      if (req.method === "POST" && path === "/api/verify") {
        const body = await readJsonBody(req);
        const source = typeof body.source === "string" ? body.source : "";
        const maxDepth = Math.min(24, Math.max(1, Number(body.maxDepth ?? 12)));
        const maxStates = Math.min(5000, Math.max(10, Number(body.maxStates ?? 1500)));
        const inputs = body.inputs && typeof body.inputs === "object" ? body.inputs : {};
        const compiled = compileSourceForPlayground(source, baseDir);
        if (compiled.isFlow) {
          sendJson(res, 200, {
            ok: true,
            statesExplored: 0,
            transitionsExplored: 0,
            terminalStates: [],
            exhaustive: true,
            note: "Flow static topology & channel safety checked cleanly; single-machine BFS verify applies to machines/protocols.",
          });
          return;
        }
        const hostOpts = makeSafeHostOptions(sandboxDir);
        const report = verifyWasm(compiled.wasm, {
          maxDepth,
          maxStates,
          inputs,
          hostOptions: hostOpts,
        });
        sendJson(res, 200, { ...report, explanation: formatVerifyExplanation(report) });
        return;
      }

      if (req.method === "POST" && path === "/api/bench") {
        const body = await readJsonBody(req);
        const source = typeof body.source === "string" ? body.source : "";
        const view = typeof body.view === "string" && body.view.trim() ? body.view.trim() : undefined;
        const args = Array.isArray(body.args) ? body.args : [];
        const iters = Math.min(2000, Math.max(50, Number(body.iters ?? 500)));
        const skipNative = Boolean(body.skipNative ?? false);
        const report = benchmarkVerin(source, { baseDir, view, args, iters, skipNative });
        sendJson(res, 200, { ok: report.allParityOk, report, table: formatBenchReport(report) });
        return;
      }

      if (req.method === "POST" && path === "/api/trace") {
        const body = await readJsonBody(req);
        const source = typeof body.source === "string" ? body.source : "";
        const inputs = body.inputs && typeof body.inputs === "object" ? (body.inputs as Record<string, unknown>) : {};
        const events = Array.isArray(body.events)
          ? body.events.map((e: any) => ({ name: String(e?.name ?? ""), args: Array.isArray(e?.args) ? e.args : [] }))
          : [];
        const report = traceExecution(source, {
          label: "playground.verin",
          baseDir,
          inputs,
          events,
          hostOptions: makeSafeHostOptions(sandboxDir),
        });
        sendJson(res, 200, { ok: report.allAccepted, report, timeline: formatTraceTimeline(report) });
        return;
      }

      if (req.method === "POST" && path === "/api/export") {
        const body = await readJsonBody(req);
        const source = typeof body.source === "string" ? body.source : "";
        const format = String(body.format ?? "lean");
        const compiled = compileSourceForPlayground(source, baseDir);
        let content = "";
        if (format === "lean") {
          content = emitLean4(compiled.checked);
        } else if (format === "tla") {
          content = emitTlaPlus(compiled.checked);
        } else if (format === "smt") {
          content = emitSmtLib(compiled.checked);
        } else if (format === "bindgen") {
          if (compiled.isFlow) {
            content = "// bindgen generates typed single-machine wrappers; select a machine or protocol example.\n";
          } else {
            content = generateTypeScriptBindings(compiled.wasm, {
              name: "PlaygroundMachine",
              inlineWasm: false,
            });
          }
        } else if (format === "manifest") {
          content = JSON.stringify(compiled.manifest ?? { flow: compiled.ast.flows[0]?.name }, null, 2);
        } else {
          sendJson(res, 400, { ok: false, error: `Unknown export format '${format}'` });
          return;
        }
        sendJson(res, 200, { ok: true, format, content });
        return;
      }

      sendJson(res, 404, { ok: false, error: `Not found: ${path}` });
    } catch (err: any) {
      sendJson(res, 400, {
        ok: false,
        error: err?.message ?? String(err),
        diagnostics: err?.diagnostics ?? undefined,
      });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => resolve());
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : requestedPort;
  const displayHost = host === "0.0.0.0" ? "127.0.0.1" : host;

  return {
    url: `http://${displayHost}:${actualPort}`,
    host,
    port: actualPort,
    close(): Promise<void> {
      return new Promise((resolve, reject) => {
        server.close((err) => {
          try {
            rmSync(sandboxDir, { recursive: true, force: true });
          } catch {
            // ignore cleanup errors
          }
          if (err) reject(err);
          else resolve();
        });
      });
    },
  };
}

const PLAYGROUND_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Verin Playground</title>
  <style>
    :root {
      --bg: #0d1117;
      --panel: #161b22;
      --panel-alt: #1c222b;
      --border: #30363d;
      --text: #e6edf3;
      --muted: #8b949e;
      --accent: #58a6ff;
      --accent-soft: rgba(88, 166, 255, 0.14);
      --green: #3fb950;
      --green-soft: rgba(63, 185, 80, 0.15);
      --red: #f85149;
      --red-soft: rgba(248, 81, 73, 0.15);
      --amber: #d29922;
      --amber-soft: rgba(210, 153, 34, 0.16);
      --purple: #bc8cff;
      --mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif;
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0; padding: 0; height: 100%; width: 100%;
      background: var(--bg); color: var(--text); font-family: var(--sans);
      overflow: hidden;
    }
    body { display: flex; flex-direction: column; }
    header {
      height: 52px; padding: 0 14px;
      background: var(--panel); border-bottom: 1px solid var(--border);
      display: flex; align-items: center; gap: 10px; flex-shrink: 0;
    }
    .brand {
      font-weight: 700; font-size: 15px; letter-spacing: -0.01em;
      display: flex; align-items: center; gap: 8px; margin-right: 6px;
    }
    .brand-tag {
      font-size: 11px; font-weight: 600; color: var(--accent);
      background: var(--accent-soft); padding: 2px 7px; border-radius: 999px;
      border: 1px solid rgba(88, 166, 255, 0.35);
    }
    select, button, input {
      font-family: var(--sans); font-size: 13px; color: var(--text);
      background: var(--panel-alt); border: 1px solid var(--border);
      border-radius: 6px; padding: 6px 10px; outline: none;
    }
    select:hover, button:hover { border-color: #484f58; }
    button { cursor: pointer; font-weight: 500; display: inline-flex; align-items: center; gap: 6px; }
    button.primary { background: #238636; border-color: #2ea043; color: #fff; }
    button.primary:hover { background: #2ea043; }
    button.accent { background: #1f6feb; border-color: #388bfd; color: #fff; }
    button.accent:hover { background: #388bfd; }
    button.ghost { background: transparent; }
    button.sm { padding: 4px 8px; font-size: 12px; }
    .spacer { flex: 1; }
    .pill {
      font-family: var(--mono); font-size: 11px; padding: 3px 8px;
      border-radius: 999px; border: 1px solid var(--border); background: var(--bg);
      color: var(--muted); white-space: nowrap;
    }
    .pill.ok { color: var(--green); border-color: rgba(63, 185, 80, 0.4); background: var(--green-soft); }
    .pill.err { color: var(--red); border-color: rgba(248, 81, 73, 0.4); background: var(--red-soft); }
    .pill.warn { color: var(--amber); border-color: rgba(210, 153, 34, 0.4); background: var(--amber-soft); }

    main {
      flex: 1; display: grid; grid-template-columns: 1.08fr 0.92fr;
      min-height: 0; overflow: hidden;
    }
    .pane { display: flex; flex-direction: column; min-height: 0; overflow: hidden; }
    .pane-left { border-right: 1px solid var(--border); }
    .subbar {
      height: 36px; padding: 0 12px;
      background: var(--panel); border-bottom: 1px solid var(--border);
      display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--muted);
      flex-shrink: 0;
    }
    .editor-wrap { flex: 1; position: relative; min-height: 0; }
    #editor { width: 100%; height: 100%; }
    #fallback-editor {
      display: none; width: 100%; height: 100%; resize: none; border: 0;
      background: var(--bg); color: var(--text); font-family: var(--mono);
      font-size: 13px; line-height: 1.5; padding: 12px; outline: none;
    }
    .diag-bar {
      max-height: 120px; overflow-y: auto; border-top: 1px solid var(--border);
      background: var(--panel); padding: 6px 12px; font-family: var(--mono); font-size: 12px;
      display: none;
    }
    .diag-item { padding: 3px 0; display: flex; gap: 8px; }
    .diag-err { color: var(--red); }
    .diag-warn { color: var(--amber); }

    .tabs {
      display: flex; background: var(--panel); border-bottom: 1px solid var(--border);
      padding: 0 8px; gap: 4px; flex-shrink: 0; height: 38px; align-items: flex-end;
    }
    .tab {
      border: none; border-bottom: 2px solid transparent; border-radius: 6px 6px 0 0;
      background: transparent; color: var(--muted); padding: 8px 12px; font-size: 13px;
    }
    .tab.active { color: var(--text); border-bottom-color: var(--accent); background: var(--bg); }
    .tab-panel { display: none; flex: 1; overflow-y: auto; padding: 14px; gap: 12px; flex-direction: column; }
    .tab-panel.active { display: flex; }

    .card {
      background: var(--panel); border: 1px solid var(--border);
      border-radius: 8px; padding: 12px;
    }
    .card-title {
      font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em;
      color: var(--muted); margin-bottom: 10px; display: flex; align-items: center; justify-content: space-between;
    }
    #mermaid-box {
      background: #0b0f15; border-radius: 6px; padding: 12px;
      min-height: 150px; overflow: auto; display: flex; justify-content: center;
    }
    #mermaid-box svg { max-width: 100%; height: auto; }
    .event-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .event-btn {
      background: var(--accent-soft); border-color: rgba(88, 166, 255, 0.4); color: #9ecbff;
      font-family: var(--mono); font-size: 12px;
    }
    .event-btn:hover { background: rgba(88, 166, 255, 0.25); }
    .timer-btn {
      background: var(--amber-soft); border-color: rgba(210, 153, 34, 0.45); color: #f2cc60;
      font-family: var(--mono); font-size: 12px;
    }
    .timer-btn:hover { background: rgba(210, 153, 34, 0.28); }
    .kv-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 8px; }
    .kv-item {
      background: var(--bg); border: 1px solid var(--border); border-radius: 6px; padding: 8px 10px;
    }
    .kv-key { font-family: var(--mono); font-size: 11px; color: var(--muted); }
    .kv-val { font-family: var(--mono); font-size: 14px; color: var(--text); margin-top: 2px; word-break: break-word; }
    pre.code {
      margin: 0; background: var(--bg); border: 1px solid var(--border); border-radius: 6px;
      padding: 10px 12px; font-family: var(--mono); font-size: 12px; line-height: 1.5;
      overflow-x: auto; white-space: pre-wrap; word-break: break-word;
    }
    .test-item {
      border: 1px solid var(--border); border-radius: 6px; padding: 10px 12px;
      background: var(--bg); margin-bottom: 8px;
    }
    .test-item.pass { border-left: 3px solid var(--green); }
    .test-item.fail { border-left: 3px solid var(--red); }
    .test-head { display: flex; align-items: center; justify-content: space-between; font-size: 13px; font-weight: 600; }
    .test-err { font-family: var(--mono); font-size: 12px; color: var(--red); margin-top: 6px; white-space: pre-wrap; }
    .hint {
      font-size: 12px; color: var(--muted); background: var(--accent-soft);
      border: 1px solid rgba(88, 166, 255, 0.25); border-radius: 6px; padding: 8px 10px;
    }
    .export-bar { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 10px; }
    .export-bar button.active { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); }
    @media (max-width: 960px) {
      main { grid-template-columns: 1fr; grid-template-rows: 1fr 1fr; }
      .pane-left { border-right: none; border-bottom: 1px solid var(--border); }
    }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <span>Verin</span>
      <span class="brand-tag">v0.6.0 Playground</span>
    </div>
    <select id="example-select" title="Load example"></select>
    <button id="btn-run" class="primary" title="Compile & Run (Ctrl/Cmd+Enter)">▶ Run / Reset</button>
    <button id="btn-test" class="accent" title="Run Inline Tests (Ctrl/Cmd+Shift+Enter)">✓ Run Tests</button>
    <button id="btn-verify" title="Exhaustive Model Check">◈ Verify</button>
    <button id="btn-bench" title="Benchmark Safe WASM vs Fast WASM vs LLVM Native">⚡ Bench</button>
    <button id="btn-fmt" class="ghost" title="Format code (Shift+Alt+F)">Format</button>
    <div class="spacer"></div>
    <span id="wasm-pill" class="pill">0 B .wasm</span>
    <span id="lsp-pill" class="pill ok">LSP Ready</span>
  </header>

  <main>
    <section class="pane pane-left">
      <div class="subbar">
        <span id="example-desc">Interactive WASM compiler, live IntelliSense, and inline test runner.</span>
        <span class="spacer"></span>
        <span>Ctrl+Space: IntelliSense · Hover: Docs</span>
      </div>
      <div class="editor-wrap">
        <div id="editor"></div>
        <textarea id="fallback-editor" spellcheck="false"></textarea>
      </div>
      <div id="diag-bar" class="diag-bar"></div>
      <div id="quickfix-bar" style="display:none;padding:6px 12px;background:#0f172a;border-top:1px solid var(--border);gap:6px;flex-wrap:wrap;align-items:center;"></div>
    </section>

    <section class="pane">
      <div class="tabs">
        <button class="tab active" data-tab="runner">Runner &amp; Diagram</button>
        <button class="tab" data-tab="tests" id="tab-tests">Tests</button>
        <button class="tab" data-tab="verify" id="tab-verify">Verify</button>
        <button class="tab" data-tab="trace" id="tab-trace">Trace</button>
        <button class="tab" data-tab="bench" id="tab-bench">Bench</button>
        <button class="tab" data-tab="export">Export</button>
      </div>

      <div id="panel-runner" class="tab-panel active">
        <div class="card">
          <div class="card-title">
            <span>Live Statechart / Flow</span>
            <span id="state-pill" class="pill">idle</span>
          </div>
          <div id="mermaid-box"><span style="color:var(--muted);font-size:12px;">Click Run to inspect live statechart</span></div>
        </div>

        <div class="card" id="events-card">
          <div class="card-title">
            <span>Dispatch Event / Virtual Clock</span>
            <input id="event-args" type="text" placeholder='Optional args, e.g. "Coffee", 6 or ["alice"]' style="width:240px;padding:3px 8px;font-size:12px;font-family:var(--mono);" />
          </div>
          <div id="events-list" class="event-row"></div>
          <div id="refused-box" style="margin-top:8px;display:none;" class="test-err"></div>
        </div>

        <div class="card" id="views-card" style="display:none;">
          <div class="card-title"><span>Live Views (WASM)</span></div>
          <div id="views-grid" class="kv-grid"></div>
        </div>

        <div class="card">
          <div class="card-title"><span>Durable State &amp; Output</span></div>
          <div id="vars-grid" class="kv-grid" style="margin-bottom:8px;"></div>
          <pre id="output-box" class="code" style="display:none;"></pre>
        </div>

        <div class="card">
          <div class="card-title">
            <span>Snapshot &amp; Hash-Chained Journal</span>
            <span id="journal-pill" class="pill">0 entries</span>
          </div>
          <pre id="snapshot-box" class="code">Click "Run / Reset" to initialize the WASM machine.</pre>
        </div>
      </div>

      <div id="panel-tests" class="tab-panel">
        <div class="hint">
          You can edit or add <code>test "name" { ... }</code> blocks directly in the left editor and click <strong>Run Tests</strong> (<code>Ctrl/Cmd+Shift+Enter</code>). Virtual clock timers (<code>run.advance(24h)</code>) run instantaneously.
        </div>
        <div id="tests-summary" style="font-size:13px;font-weight:600;"></div>
        <div id="tests-list"></div>
      </div>

      <div id="panel-verify" class="tab-panel">
        <div class="card">
          <div class="card-title">
            <span>Exhaustive BFS Model Checker</span>
            <div style="display:flex;gap:6px;align-items:center;">
              <label style="font-size:11px;color:var(--muted);">Depth <input id="verify-depth" type="number" value="12" min="1" max="24" style="width:56px;padding:2px 6px;" /></label>
              <label style="font-size:11px;color:var(--muted);">Max States <input id="verify-states" type="number" value="1500" min="10" max="5000" style="width:74px;padding:2px 6px;" /></label>
              <button id="btn-verify-run" class="sm accent">Run Verify</button>
            </div>
          </div>
          <div id="verify-output" style="font-size:13px;color:var(--muted);">
            Click <strong>Verify</strong> to exhaustively check <code>invariant</code>, <code>ensure</code>, and <code>eventually</code> properties over the compiled <code>.wasm</code>.
          </div>
        </div>
      </div>

      <div id="panel-trace" class="tab-panel">
        <div class="card">
          <div class="card-title">
            <span>Interactive Execution Trace &amp; Var-Diff Stepper</span>
            <div style="display:flex;gap:6px;align-items:center;">
              <button id="btn-trace-reset" class="sm">↺ Reset</button>
              <button id="btn-trace-run" class="sm accent">▶ Trace</button>
            </div>
          </div>
          <div id="trace-chips" class="event-row" style="margin-bottom:8px;"></div>
          <div id="trace-output" style="font-size:13px;color:var(--muted);">
            Click <strong>Trace</strong> to initialize and step through events/timers with live per-step <code>var</code> diffs and fuel accounting.
          </div>
        </div>
      </div>

      <div id="panel-bench" class="tab-panel">
        <div class="card">
          <div class="card-title">
            <span>3-Engine Benchmark &amp; Parity Prover</span>
            <button id="btn-bench-run" class="sm accent">⚡ Run Benchmark</button>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px;font-size:12px;">
            <label style="color:var(--muted);">View <input id="bench-view" type="text" placeholder="(auto)" style="width:120px;padding:3px 7px;font-family:var(--mono);font-size:12px;" /></label>
            <label style="color:var(--muted);">Args <input id="bench-args" type="text" placeholder='[]' style="width:160px;padding:3px 7px;font-family:var(--mono);font-size:12px;" /></label>
            <label style="color:var(--muted);">Iters <input id="bench-iters" type="number" value="2000" min="50" max="500000" style="width:76px;padding:3px 7px;" /></label>
            <label style="color:var(--muted);display:flex;align-items:center;gap:4px;"><input id="bench-skip-native" type="checkbox" /> WASM only</label>
          </div>
          <div id="bench-output" style="font-size:13px;color:var(--muted);">
            Click <strong>Run Benchmark</strong> to compare <code>Safe WASM</code> vs <code>Fast i64 WASM</code> vs <code>LLVM Native</code> with automatic bit-for-bit parity verification.
          </div>
        </div>
      </div>

      <div id="panel-export" class="tab-panel">
        <div class="card">
          <div class="card-title">
            <span>Formal Models, TypeScript Bindings &amp; Manifest</span>
            <button id="btn-copy-export" class="sm">Copy</button>
          </div>
          <div class="export-bar">
            <button class="sm active" data-export="lean">Lean 4</button>
            <button class="sm" data-export="tla">TLA+</button>
            <button class="sm" data-export="smt">Z3 SMT-LIB2</button>
            <button class="sm" data-export="bindgen">TypeScript bindgen</button>
            <button class="sm" data-export="manifest">.wasm Manifest</button>
          </div>
          <pre id="export-box" class="code">Select a format to export from the current source.</pre>
        </div>
      </div>
    </section>
  </main>

  <script src="https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js"></script>
  <script src="https://cdn.jsdelivr.net/npm/monaco-editor@0.52.2/min/vs/loader.js"></script>
  <script>
    (function() {
      let examples = [];
      let editor = null;
      let useFallback = false;
      let currentSnapshot = null;
      let currentMermaid = "";
      let currentIsFlow = false;
      let flowEvents = [];
      let activeExportFormat = "lean";
      let analyzeTimer = null;
      let mermaidCounter = 0;

      if (window.mermaid) {
        window.mermaid.initialize({ startOnLoad: false, theme: "dark", securityLevel: "loose" });
      }

      const fallbackEl = document.getElementById("fallback-editor");
      function getSource() {
        return useFallback ? fallbackEl.value : (editor ? editor.getValue() : "");
      }
      function setSource(src) {
        if (useFallback) fallbackEl.value = src;
        else if (editor) editor.setValue(src);
      }

      async function api(path, body) {
        const res = await fetch(path, {
          method: body ? "POST" : "GET",
          headers: body ? { "Content-Type": "application/json" } : undefined,
          body: body ? JSON.stringify(body) : undefined,
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
        return data;
      }

      function parseEventArgs(raw) {
        const s = raw.trim();
        if (!s) return [];
        try {
          const parsed = JSON.parse(s.startsWith("[") ? s : "[" + s + "]");
          return Array.isArray(parsed) ? parsed : [parsed];
        } catch {
          return s.split(",").map(p => {
            const t = p.trim();
            if (t === "true") return true;
            if (t === "false") return false;
            if (t === "null") return null;
            if (/^-?\\d+(\\.\\d+)?$/.test(t)) return Number(t);
            return t.replace(/^["']|["']$/g, "");
          });
        }
      }

      function highlightMermaid(mermaidSrc, activeState) {
        if (!mermaidSrc) return "";
        if (!activeState || !mermaidSrc.includes("stateDiagram")) return mermaidSrc;
        const safe = String(activeState).replace(/[^a-zA-Z0-9_]/g, "");
        if (!safe) return mermaidSrc;
        return mermaidSrc + "\\n  classDef activeState fill:#1f6feb,stroke:#79c0ff,stroke-width:2.5px,color:#ffffff\\n  class " + safe + " activeState\\n";
      }

      async function renderMermaid(mermaidSrc, activeState) {
        const box = document.getElementById("mermaid-box");
        if (!mermaidSrc) {
          box.innerHTML = '<span style="color:var(--muted);font-size:12px;">No diagram available (fix syntax errors first).</span>';
          return;
        }
        const finalCode = highlightMermaid(mermaidSrc, activeState);
        if (!window.mermaid) {
          box.innerHTML = '<pre class="code">' + escapeHtml(finalCode) + '</pre>';
          return;
        }
        try {
          const id = "mmd_" + (++mermaidCounter);
          const rendered = await window.mermaid.render(id, finalCode);
          box.innerHTML = rendered.svg;
        } catch (err) {
          box.innerHTML = '<pre class="code">' + escapeHtml(finalCode) + '</pre>';
        }
      }

      function escapeHtml(s) {
        return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      }

      function renderDiagnostics(diagnostics) {
        const pill = document.getElementById("lsp-pill");
        const bar = document.getElementById("diag-bar");
        const errs = diagnostics.filter(d => d.severity === 1);
        const warns = diagnostics.filter(d => d.severity === 2);

        if (errs.length > 0) {
          pill.className = "pill err";
          pill.textContent = errs.length + " error" + (errs.length > 1 ? "s" : "");
        } else if (warns.length > 0) {
          pill.className = "pill warn";
          pill.textContent = warns.length + " warning" + (warns.length > 1 ? "s" : "");
        } else {
          pill.className = "pill ok";
          pill.textContent = "LSP OK";
        }

        if (diagnostics.length === 0) {
          bar.style.display = "none";
          bar.innerHTML = "";
        } else {
          bar.style.display = "block";
          bar.innerHTML = diagnostics.map(d => {
            const line = (d.range?.start?.line ?? 0) + 1;
            const col = (d.range?.start?.character ?? 0) + 1;
            const cls = d.severity === 1 ? "diag-err" : "diag-warn";
            const tag = d.severity === 1 ? "ERR" : "WARN";
            return '<div class="diag-item ' + cls + '"><span>[' + tag + ' ' + line + ':' + col + ']</span><span>' + escapeHtml(d.message) + '</span></div>';
          }).join("");
        }

        if (editor && window.monaco) {
          const model = editor.getModel();
          if (model) {
            const markers = diagnostics.map(d => ({
              severity: d.severity === 1 ? monaco.MarkerSeverity.Error : monaco.MarkerSeverity.Warning,
              message: d.message,
              startLineNumber: (d.range?.start?.line ?? 0) + 1,
              startColumn: (d.range?.start?.character ?? 0) + 1,
              endLineNumber: (d.range?.end?.line ?? d.range?.start?.line ?? 0) + 1,
              endColumn: Math.max(2, (d.range?.end?.character ?? 0) + 1),
            }));
            monaco.editor.setModelMarkers(model, "verin-lsp", markers);
          }
        }
      }

      function applyQuickFixEdits(action) {
        const lines = getSource().split("\\n");
        const edits = [];
        const ch = (action.edit && action.edit.changes) || {};
        for (const key of Object.keys(ch)) {
          for (const ed of ch[key]) edits.push(ed);
        }
        edits.sort((a, b) => (b.range.start.line - a.range.start.line) || (b.range.start.character - a.range.start.character));
        for (const ed of edits) {
          const sl = ed.range.start.line, sc = ed.range.start.character;
          const el = ed.range.end.line, ec = ed.range.end.character;
          const before = (lines[sl] || "").slice(0, sc);
          const after = (lines[el] || "").slice(ec);
          const inserted = (before + ed.newText + after).split("\\n");
          lines.splice(sl, el - sl + 1, ...inserted);
        }
        setSource(lines.join("\\n"));
        scheduleAnalyze();
      }

      async function refreshQuickFixes(source, diagnostics) {
        const qfBar = document.getElementById("quickfix-bar");
        if (!qfBar) return;
        if (!diagnostics || diagnostics.length === 0) {
          qfBar.style.display = "none";
          qfBar.innerHTML = "";
          return;
        }
        try {
          const data = await api("/api/lsp/codeAction", { source, startLine: 0, endLine: Math.max(0, source.split("\\n").length - 1) });
          const actions = (data.actions || []).slice(0, 6);
          if (actions.length === 0) {
            qfBar.style.display = "none";
            qfBar.innerHTML = "";
            return;
          }
          qfBar.style.display = "flex";
          qfBar.innerHTML = '<span style="font-size:11px;color:var(--muted);margin-right:4px;">Quick-fixes:</span>';
          for (const a of actions) {
            const btn = document.createElement("button");
            btn.className = "sm";
            btn.style.fontSize = "11px";
            btn.textContent = "💡 " + a.title;
            btn.addEventListener("click", () => applyQuickFixEdits(a));
            qfBar.appendChild(btn);
          }
        } catch {
          qfBar.style.display = "none";
        }
      }

      async function analyzeLive() {
        try {
          const src = getSource();
          const data = await api("/api/lsp/analyze", { source: src });
          renderDiagnostics(data.diagnostics || []);
          refreshQuickFixes(src, data.diagnostics || []);
          document.getElementById("wasm-pill").textContent = data.isFlow
            ? "Multi-Actor Flow"
            : (data.wasmBytes ? data.wasmBytes + " B .wasm" : "— .wasm");
          if (data.mermaid && data.mermaid !== currentMermaid) {
            currentMermaid = data.mermaid;
            await renderMermaid(currentMermaid, currentSnapshot?.state);
          }
        } catch (err) {
          // ignore transient errors
        }
      }

      function scheduleAnalyze() {
        clearTimeout(analyzeTimer);
        analyzeTimer = setTimeout(analyzeLive, 220);
      }

      function renderRunState(data) {
        const statePill = document.getElementById("state-pill");
        const eventsList = document.getElementById("events-list");
        const refusedBox = document.getElementById("refused-box");
        const viewsCard = document.getElementById("views-card");
        const viewsGrid = document.getElementById("views-grid");
        const varsGrid = document.getElementById("vars-grid");
        const outputBox = document.getElementById("output-box");
        const snapshotBox = document.getElementById("snapshot-box");
        const journalPill = document.getElementById("journal-pill");

        refusedBox.style.display = "none";

        if (data.isFlow) {
          currentIsFlow = true;
          currentSnapshot = null;
          statePill.className = "pill ok";
          statePill.textContent = "FLOW READY";
          eventsList.innerHTML = '<span style="color:var(--muted);font-size:12px;">Multi-actor flow validated. Send a node event via format <code>node:event</code> below or inspect the live topology above.</span>';
          viewsCard.style.display = "none";
          varsGrid.innerHTML = "";
          outputBox.style.display = "none";
          snapshotBox.textContent = JSON.stringify(data.flowSummary, null, 2);
          journalPill.textContent = "flow";
          return;
        }

        currentIsFlow = false;
        currentSnapshot = data.snapshot;
        const snap = data.snapshot;

        if (data.done) {
          statePill.className = "pill ok";
          statePill.textContent = "FINAL: " + snap.state;
        } else {
          statePill.className = "pill warn";
          statePill.textContent = "PAUSED: " + snap.state;
        }

        renderMermaid(currentMermaid, snap.state);

        // Events & Timers
        eventsList.innerHTML = "";
        const allowed = snap.waiting?.events || [];
        const timers = snap.waiting?.timers || [];

        if (data.done) {
          eventsList.innerHTML = '<span style="color:var(--green);font-size:12px;">Machine reached final state <code>' + escapeHtml(snap.state) + '</code>. Click <strong>Run / Reset</strong> to run again.</span>';
        } else {
          for (const evName of allowed) {
            const btn = document.createElement("button");
            btn.className = "event-btn sm";
            btn.textContent = "⚡ " + evName;
            btn.onclick = () => dispatchEvent(evName);
            eventsList.appendChild(btn);
          }
          for (const t of timers) {
            const btn = document.createElement("button");
            btn.className = "timer-btn sm";
            btn.textContent = "⏱ Fire " + t.kind + " (" + t.durationMs + "ms)";
            btn.onclick = () => dispatchEvent(t.id, []);
            eventsList.appendChild(btn);
          }
          if (allowed.length === 0 && timers.length === 0) {
            eventsList.innerHTML = '<span style="color:var(--muted);font-size:12px;">No waiting events or timers.</span>';
          }
        }

        if (data.refused) {
          refusedBox.style.display = "block";
          refusedBox.textContent = "Refused: " + JSON.stringify(data.refused);
        }

        // Views
        const viewEntries = Object.entries(data.views || {});
        if (viewEntries.length > 0) {
          viewsCard.style.display = "block";
          viewsGrid.innerHTML = viewEntries.map(([k, v]) =>
            '<div class="kv-item"><div class="kv-key">view ' + escapeHtml(k) + '</div><div class="kv-val">' + escapeHtml(JSON.stringify(v)) + '</div></div>'
          ).join("");
        } else {
          viewsCard.style.display = "none";
        }

        // Durable vars (with live bitset flag decoding for v0.6.0 packed bitsets!)
        const varEntries = Object.entries(snap.rootVars || {}).filter(([k]) => !k.startsWith("__"));
        const bsDefs = data.bitsets || {};
        const varBs = data.varBitsets || {};
        varsGrid.innerHTML = varEntries.length > 0
          ? varEntries.map(([k, v]) => {
              const bsName = varBs[k];
              const flags = bsName && bsDefs[bsName] ? bsDefs[bsName] : null;
              let valHtml = escapeHtml(JSON.stringify(v));
              let keyLabel = "var " + escapeHtml(k);
              if (flags && typeof v === "number") {
                const active = flags.filter(f => (v & f.mask) !== 0).map(f => f.name);
                const hex = "0x" + (v >>> 0).toString(16).padStart(2, "0");
                keyLabel = "var " + escapeHtml(k) + " : " + escapeHtml(bsName);
                valHtml = escapeHtml(hex + (active.length ? " [" + active.join(", ") + "]" : " [none]"));
              }
              return '<div class="kv-item"><div class="kv-key">' + keyLabel + '</div><div class="kv-val">' + valHtml + '</div></div>';
            }).join("")
          : '<span style="color:var(--muted);font-size:12px;">No top-level durable vars.</span>';

        const outParts = [];
        if (data.ptyOutput) outParts.push("PTY:\\n" + data.ptyOutput);
        if (data.output !== undefined) outParts.push("Output: " + JSON.stringify(data.output, null, 2));
        if (data.emits && data.emits.length > 0) outParts.push("Emits: " + JSON.stringify(data.emits, null, 2));
        if (outParts.length > 0) {
          outputBox.style.display = "block";
          outputBox.textContent = outParts.join("\\n\\n");
        } else {
          outputBox.style.display = "none";
        }

        journalPill.textContent = (snap.journal?.length ?? 0) + " journal entries";
        snapshotBox.textContent = JSON.stringify(snap, null, 2);
      }

      async function runMachine() {
        switchTab("runner");
        try {
          const data = await api("/api/init", { source: getSource(), inputs: {} });
          currentMermaid = data.mermaid || currentMermaid;
          document.getElementById("wasm-pill").textContent = data.isFlow
            ? "Multi-Actor Flow"
            : data.wasmBytes + " B .wasm";
          renderRunState(data);
        } catch (err) {
          document.getElementById("snapshot-box").textContent = "Error: " + err.message;
        }
      }

      async function dispatchEvent(name, explicitArgs) {
        if (!currentSnapshot) return;
        const args = explicitArgs !== undefined
          ? explicitArgs
          : parseEventArgs(document.getElementById("event-args").value);
        try {
          const data = await api("/api/step", {
            source: getSource(),
            snapshot: currentSnapshot,
            event: { name, args },
          });
          renderRunState(data);
        } catch (err) {
          const refusedBox = document.getElementById("refused-box");
          refusedBox.style.display = "block";
          refusedBox.textContent = "Step error: " + err.message;
        }
      }

      async function runTests() {
        switchTab("tests");
        const summary = document.getElementById("tests-summary");
        const list = document.getElementById("tests-list");
        const tabBtn = document.getElementById("tab-tests");
        summary.textContent = "Running inline tests...";
        list.innerHTML = "";
        try {
          const data = await api("/api/test", { source: getSource(), includeDoctests: true });
          const total = data.passed + data.failed;
          tabBtn.textContent = total > 0 ? "Tests (" + data.passed + "/" + total + ")" : "Tests";
          if (total === 0) {
            summary.innerHTML = '<span style="color:var(--muted);">No <code>test "..." { ... }</code> blocks in this file yet. Add one in the editor!</span>';
            return;
          }
          summary.innerHTML = data.failed === 0
            ? '<span style="color:var(--green);">✓ All ' + data.passed + ' test' + (data.passed === 1 ? '' : 's') + ' passed</span>'
            : '<span style="color:var(--red);">✗ ' + data.failed + ' failed</span>, ' + data.passed + ' passed';
          list.innerHTML = data.results.map(r =>
            '<div class="test-item ' + (r.passed ? 'pass' : 'fail') + '">' +
              '<div class="test-head"><span>' + (r.passed ? '✓ ' : '✗ ') + escapeHtml(r.name) + '</span><span style="color:var(--muted);font-weight:400;font-family:var(--mono);font-size:11px;">' + r.durationMs + 'ms</span></div>' +
              (r.error ? '<div class="test-err">' + escapeHtml(r.error) + '</div>' : '') +
            '</div>'
          ).join("");
        } catch (err) {
          tabBtn.textContent = "Tests (!)";
          summary.innerHTML = '<span style="color:var(--red);">Test runner error</span>';
          list.innerHTML = '<div class="test-err">' + escapeHtml(err.message) + '</div>';
        }
      }

      async function runVerify() {
        switchTab("verify");
        const out = document.getElementById("verify-output");
        out.innerHTML = "Running exhaustive BFS verification...";
        try {
          const maxDepth = Number(document.getElementById("verify-depth").value || 12);
          const maxStates = Number(document.getElementById("verify-states").value || 1500);
          const data = await api("/api/verify", { source: getSource(), maxDepth, maxStates });
          if (data.note) {
            out.innerHTML = '<div class="pill ok" style="display:inline-block;margin-bottom:8px;">FLOW CHECKED</div><div>' + escapeHtml(data.note) + '</div>';
            return;
          }
          if (data.ok) {
            out.innerHTML =
              '<div class="pill ok" style="display:inline-block;margin-bottom:10px;">✓ VERIFIED SAFE &amp; LIVE</div>' +
              '<div class="kv-grid">' +
                '<div class="kv-item"><div class="kv-key">States Explored</div><div class="kv-val">' + data.statesExplored + '</div></div>' +
                '<div class="kv-item"><div class="kv-key">Transitions</div><div class="kv-val">' + data.transitionsExplored + '</div></div>' +
                '<div class="kv-item"><div class="kv-key">Exhaustive</div><div class="kv-val">' + data.exhaustive + '</div></div>' +
                '<div class="kv-item"><div class="kv-key">Terminal States</div><div class="kv-val">' + escapeHtml((data.terminalStates || []).join(", ") || "none") + '</div></div>' +
              '</div>';
          } else {
            const v = data.violation || {};
            const steps = (v.counterexample || []).map((s, idx) =>
              (idx + 1) + ". " + s.from + " --(" + s.event + (s.args?.length ? "(" + JSON.stringify(s.args) + ")" : "") + ")--> " + (s.to || "VIOLATION")
            ).join("\\n");
            const explainHtml = data.explanation
              ? '<div class="card-title" style="margin-top:10px;"><span>Plain-English Explanation</span></div><pre class="code">' + escapeHtml(data.explanation) + '</pre>'
              : '';
            out.innerHTML =
              '<div class="pill err" style="display:inline-block;margin-bottom:10px;">✗ VIOLATION FOUND (' + escapeHtml(v.kind || "error") + ')</div>' +
              '<div class="test-err" style="margin-bottom:10px;">' + escapeHtml(v.message || "Property violated") + '</div>' +
              '<div class="card-title"><span>Shortest Counterexample Trace</span></div>' +
              '<pre class="code">' + escapeHtml(steps || "(at initial state)") + '</pre>' +
              explainHtml;
          }
        } catch (err) {
          out.innerHTML = '<div class="test-err">' + escapeHtml(err.message) + '</div>';
        }
      }

      let traceEvents = [];

      async function runTrace(reset) {
        switchTab("trace");
        if (reset) traceEvents = [];
        const out = document.getElementById("trace-output");
        const chips = document.getElementById("trace-chips");
        out.innerHTML = "Tracing execution...";
        try {
          const data = await api("/api/trace", { source: getSource(), events: traceEvents });
          const rep = data.report || {};
          const steps = rep.steps || [];
          const last = steps[steps.length - 1];
          chips.innerHTML = "";
          if (last && !last.done) {
            for (const ev of (last.waitingEvents || [])) {
              const btn = document.createElement("button");
              btn.className = "sm";
              btn.textContent = "+ on " + ev;
              btn.onclick = () => { traceEvents.push({ name: ev, args: [] }); runTrace(false); };
              chips.appendChild(btn);
            }
            for (const tmr of (last.waitingTimers || [])) {
              const btn = document.createElement("button");
              btn.className = "sm accent";
              btn.textContent = "⏱ Tick " + tmr;
              btn.onclick = () => { traceEvents.push({ name: "@timer", args: [] }); runTrace(false); };
              chips.appendChild(btn);
            }
          }
          const badge = '<div class="pill ' + (rep.allAccepted ? 'ok' : 'err') + '" style="display:inline-block;margin-bottom:8px;">' +
            'state=' + escapeHtml(String(rep.finalState || "")) + ' &middot; ' + steps.length + ' steps &middot; ' + (rep.totalFuel || 0) + ' fuel' +
            (rep.done ? ' &middot; FINAL' : '') + '</div>';
          out.innerHTML = badge + '<pre class="code">' + escapeHtml(data.timeline || "") + '</pre>';
        } catch (err) {
          chips.innerHTML = "";
          out.innerHTML = '<div class="test-err">' + escapeHtml(err.message) + '</div>';
        }
      }

      async function runBench() {
        switchTab("bench");
        const out = document.getElementById("bench-output");
        out.innerHTML = "Benchmarking Safe WASM, Fast i64 WASM, and LLVM Native (compiling + calibrating)...";
        try {
          const view = document.getElementById("bench-view").value.trim() || undefined;
          const rawArgs = document.getElementById("bench-args").value.trim();
          const args = rawArgs ? JSON.parse(rawArgs) : [];
          const iters = Number(document.getElementById("bench-iters").value || 2000);
          const skipNative = !!document.getElementById("bench-skip-native").checked;
          const data = await api("/api/bench", { source: getSource(), view, args, iters, skipNative });
          const rep = data.report || {};
          const engines = rep.engines || [];
          const safeUs = (engines.find(e => e.engine === "safe-wasm")?.usPerOp) || (engines[0]?.usPerOp) || 1;
          const maxUs = Math.max(...engines.map(e => e.usPerOp || 0), 0.001);
          const barsHtml = engines.map(e => {
            const pct = Math.max(4, Math.round(((e.usPerOp || 0) / maxUs) * 100));
            const lat = e.usPerOp < 1 ? (e.usPerOp * 1000).toFixed(1) + " ns" : e.usPerOp.toFixed(3) + " us";
            const speedup = e.usPerOp > 0 ? (safeUs / e.usPerOp) : 1;
            const color = e.engine === "llvm-native" ? "#10b981" : (e.engine === "fast-wasm" ? "#38bdf8" : "#818cf8");
            const parityTag = e.parityOk ? '<span class="pill ok">parity OK</span>' : '<span class="pill err">MISMATCH</span>';
            return '<div style="margin-bottom:10px;">' +
              '<div style="display:flex;justify-content:space-between;align-items:center;font-size:12px;margin-bottom:4px;">' +
                '<strong>' + escapeHtml(e.engine) + '</strong>' +
                '<span style="font-family:var(--mono);">' + lat + ' &middot; <strong>' + speedup.toFixed(2) + 'x</strong> &middot; ' + (Number(e.artifactBytes || 0) / 1024).toFixed(1) + ' KB ' + parityTag + '</span>' +
              '</div>' +
              '<div style="background:#0f172a;border-radius:6px;height:10px;overflow:hidden;"><div style="width:' + pct + '%;height:100%;background:' + color + ';"></div></div>' +
            '</div>';
          }).join("");
          out.innerHTML =
            '<div class="pill ' + (rep.allParityOk ? 'ok' : 'err') + '" style="display:inline-block;margin-bottom:10px;">' +
              (rep.allParityOk ? '✓ BIT-FOR-BIT PARITY PROVEN' : '✗ ENGINE PARITY MISMATCH') +
            '</div>' +
            barsHtml +
            (data.table ? '<pre class="code" style="margin-top:8px;">' + escapeHtml(data.table) + '</pre>' : '');
        } catch (err) {
          out.innerHTML = '<div class="test-err">' + escapeHtml(err.message) + '</div>';
        }
      }

      async function runExport(format) {
        activeExportFormat = format || activeExportFormat;
        document.querySelectorAll("[data-export]").forEach(b => {
          b.classList.toggle("active", b.getAttribute("data-export") === activeExportFormat);
        });
        const box = document.getElementById("export-box");
        box.textContent = "Generating " + activeExportFormat + "...";
        try {
          const data = await api("/api/export", { source: getSource(), format: activeExportFormat });
          box.textContent = data.content;
        } catch (err) {
          box.textContent = "Export error: " + err.message;
        }
      }

      async function formatEditor() {
        try {
          const data = await api("/api/fmt", { source: getSource() });
          if (data.formatted && data.formatted !== getSource()) {
            setSource(data.formatted);
          }
        } catch (err) {
          // ignore
        }
      }

      function switchTab(name) {
        document.querySelectorAll(".tab").forEach(t => t.classList.toggle("active", t.getAttribute("data-tab") === name));
        document.querySelectorAll(".tab-panel").forEach(p => p.classList.toggle("active", p.id === "panel-" + name));
        if (name === "export") runExport(activeExportFormat);
      }

      function registerVerinMonaco(monaco) {
        monaco.languages.register({ id: "verin" });
        monaco.languages.setMonarchTokensProvider("verin", {
          keywords: [
            "use","import","as","const","input","var","sealed","secret","enum","struct","bitset",
            "policy","under","trait","has","contract","view","machine","protocol","flow",
            "state","final","initial","history","deepHistory","entry","exit","internal","always","when","raise",
            "on","after","every","run","parallel","race","repeat","until","retry","match","target","if","else","for",
            "in","while","break","continue","fn","return","emit","emits","accepts","fail","try","postpone",
            "transact","sandbox","commit","rollback","unwind","defer","errdefer","migrate","from","with",
            "wasm","unsafe","sync","invariant","ensure","eventually","flag","grammar","frame","test","assert",
            "feeds","gates","informs","triggers","cancels","true","false","null"
          ],
          tokenizer: {
            root: [
              [/\\/\\/\\/.*$/, "comment.doc"],
              [/\\/\\/.*$/, "comment"],
              [/<<<\\$?[a-zA-Z_]\\w*/, { token: "string.raw", next: "@rawBlock" }],
              [/\\$\`/, { token: "string.shell", next: "@shell" }],
              [/"([^"\\\\]|\\\\.)*"/, "string"],
              [/\\b\\d+(\\.\\d+)?(ms|s|m|h|d|kb|mb|gb|x|%)\\b/, "number.unit"],
              [/\\b\\d+(\\.\\d+)?\\b/, "number"],
              [/->|=>|\\|/, "operator.arrow"],
              [/[a-zA-Z_]\\w*/, { cases: { "@keywords": "keyword", "@default": "identifier" } }],
            ],
            rawBlock: [
              [/[a-zA-Z_]\\w*>>>/, { token: "string.raw", next: "@pop" }],
              [/./, "string.raw"],
            ],
            shell: [
              [/\`/, { token: "string.shell", next: "@pop" }],
              [/./, "string.shell"],
            ],
          },
        });

        monaco.languages.registerCompletionItemProvider("verin", {
          triggerCharacters: [".", "|", ">", " "],
          provideCompletionItems: async (model, position) => {
            try {
              const data = await api("/api/lsp/complete", {
                source: model.getValue(),
                line: position.lineNumber - 1,
                character: position.column - 1,
              });
              const word = model.getWordUntilPosition(position);
              const range = {
                startLineNumber: position.lineNumber,
                endLineNumber: position.lineNumber,
                startColumn: word.startColumn,
                endColumn: word.endColumn,
              };
              const kindMap = {
                3: monaco.languages.CompletionItemKind.Function,
                6: monaco.languages.CompletionItemKind.Variable,
                7: monaco.languages.CompletionItemKind.Class,
                8: monaco.languages.CompletionItemKind.Interface,
                9: monaco.languages.CompletionItemKind.Module,
                10: monaco.languages.CompletionItemKind.Property,
                13: monaco.languages.CompletionItemKind.Enum,
                14: monaco.languages.CompletionItemKind.Keyword,
              };
              return {
                suggestions: (data.items || []).map(it => ({
                  label: it.label,
                  kind: kindMap[it.kind] || monaco.languages.CompletionItemKind.Text,
                  detail: it.detail || "",
                  insertText: it.label,
                  range,
                })),
              };
            } catch {
              return { suggestions: [] };
            }
          },
        });

        monaco.languages.registerHoverProvider("verin", {
          provideHover: async (model, position) => {
            try {
              const data = await api("/api/lsp/hover", {
                source: model.getValue(),
                line: position.lineNumber - 1,
                character: position.column - 1,
              });
              if (!data.contents) return null;
              return { contents: [{ value: data.contents }] };
            } catch {
              return null;
            }
          },
        });

        monaco.languages.registerCodeActionProvider("verin", {
          provideCodeActions: async (model, range) => {
            try {
              const data = await api("/api/lsp/codeAction", {
                source: model.getValue(),
                startLine: Math.max(0, range.startLineNumber - 1),
                endLine: Math.max(0, range.endLineNumber - 1),
              });
              const uri = model.uri;
              const actions = (data.actions || []).map(a => {
                const edits = [];
                const ch = (a.edit && a.edit.changes) || {};
                for (const key of Object.keys(ch)) {
                  for (const ed of ch[key]) {
                    edits.push({
                      resource: uri,
                      textEdit: {
                        range: {
                          startLineNumber: ed.range.start.line + 1,
                          startColumn: ed.range.start.character + 1,
                          endLineNumber: ed.range.end.line + 1,
                          endColumn: ed.range.end.character + 1,
                        },
                        text: ed.newText,
                      },
                    });
                  }
                }
                return { title: a.title, kind: a.kind || "quickfix", isPreferred: !!a.isPreferred, edit: { edits } };
              });
              return { actions, dispose() {} };
            } catch {
              return { actions: [], dispose() {} };
            }
          },
        });
      }

      function initEditor(initialSource) {
        if (typeof window.require === "function") {
          window.require.config({ paths: { vs: "https://cdn.jsdelivr.net/npm/monaco-editor@0.52.2/min/vs" } });
          window.require(["vs/editor/editor.main"], () => {
            registerVerinMonaco(window.monaco);
            editor = window.monaco.editor.create(document.getElementById("editor"), {
              value: initialSource,
              language: "verin",
              theme: "vs-dark",
              minimap: { enabled: false },
              fontSize: 13.5,
              lineHeight: 21,
              automaticLayout: true,
              scrollBeyondLastLine: false,
              tabSize: 2,
              quickSuggestions: true,
              suggestOnTriggerCharacters: true,
            });
            editor.onDidChangeModelContent(() => scheduleAnalyze());
            editor.addCommand(window.monaco.KeyMod.CtrlCmd | window.monaco.KeyCode.Enter, () => runMachine());
            editor.addCommand(window.monaco.KeyMod.CtrlCmd | window.monaco.KeyMod.Shift | window.monaco.KeyCode.Enter, () => runTests());
            editor.addCommand(window.monaco.KeyMod.Shift | window.monaco.KeyMod.Alt | window.monaco.KeyCode.KeyF, () => formatEditor());
            analyzeLive();
            runMachine();
          }, () => enableFallback(initialSource));
        } else {
          enableFallback(initialSource);
        }
      }

      function enableFallback(initialSource) {
        useFallback = true;
        document.getElementById("editor").style.display = "none";
        fallbackEl.style.display = "block";
        fallbackEl.value = initialSource;
        fallbackEl.addEventListener("input", scheduleAnalyze);
        analyzeLive();
        runMachine();
      }

      function loadExample(id) {
        const ex = examples.find(e => e.id === id) || examples[0];
        if (!ex) return;
        document.getElementById("example-desc").textContent = ex.description;
        document.getElementById("tab-tests").textContent = "Tests";
        setSource(ex.source);
        scheduleAnalyze();
        runMachine();
      }

      // Wire UI controls
      document.getElementById("example-select").addEventListener("change", e => loadExample(e.target.value));
      document.getElementById("btn-run").addEventListener("click", runMachine);
      document.getElementById("btn-test").addEventListener("click", runTests);
      document.getElementById("btn-verify").addEventListener("click", runVerify);
      document.getElementById("btn-verify-run").addEventListener("click", runVerify);
      document.getElementById("btn-bench").addEventListener("click", runBench);
      document.getElementById("btn-bench-run").addEventListener("click", runBench);
      document.getElementById("btn-trace-run").addEventListener("click", () => runTrace(false));
      document.getElementById("btn-trace-reset").addEventListener("click", () => runTrace(true));
      document.getElementById("tab-trace").addEventListener("click", () => { if (!traceEvents.length) runTrace(true); });
      document.getElementById("btn-fmt").addEventListener("click", formatEditor);
      document.getElementById("btn-copy-export").addEventListener("click", () => {
        navigator.clipboard?.writeText(document.getElementById("export-box").textContent || "");
      });
      document.querySelectorAll(".tab").forEach(btn => {
        btn.addEventListener("click", () => switchTab(btn.getAttribute("data-tab")));
      });
      document.querySelectorAll("[data-export]").forEach(btn => {
        btn.addEventListener("click", () => runExport(btn.getAttribute("data-export")));
      });

      // Boot
      api("/api/examples").then(data => {
        examples = data.examples || [];
        const sel = document.getElementById("example-select");
        sel.innerHTML = examples.map(e =>
          '<option value="' + escapeHtml(e.id) + '">' + escapeHtml(e.title) + ' — ' + escapeHtml(e.badge) + '</option>'
        ).join("");
        const first = examples[0];
        document.getElementById("example-desc").textContent = first.description;
        initEditor(first.source);
      });
    })();
  </script>
</body>
</html>
`;
