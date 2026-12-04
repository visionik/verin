import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parse,
  check,
  compile,
  createLiveMachine,
  FlowRunner,
  resolveReplicaCount,
  buildNativeBinary,
} from "../src/index.ts";
import { LspServer } from "../src/lsp.ts";

test("1. Issue #19 Phase 1: parses edge Name, per-node with { ... }, : EdgeType, under Policy precedence, & * auto replicas", () => {
  const src = `
use sh, fs, web, net

edge FastPipe  = { cap: 256, overflow: "block" }
edge Telemetry = { cap: 32, overflow: "drop_oldest" }
policy OverrideChan = channel(buffer: 12, overflow: "drop_newest")

machine TestRunner {
  state idle { on run() -> done("ok") }
  final state done(out: str)
}

machine ProdDeploy {
  state idle { on build(x: str) -> done(x) }
  final state done(out: str)
}

machine HttpWorker {
  state ready { on ping() -> ready }
}

flow ReleaseSystem {
  supervise { strategy: oneForOne, maxRestarts: 3, window: 5m, onEscalate: halt }

  ci       = TestRunner()     under caps(sh: sh.allow(["npm"]), fs: fs.readonly("src/**"))
  deployer = ProdDeploy()     under caps(web: web.allow(["https://deploy.acme.dev/**"]))
  workers  = HttpWorker() * auto
             under caps(net: net.listen("0.0.0.0:8080"), fs: fs.readonly("dist/**"))

  ci.artifact feeds   deployer.build : FastPipe
  ci.metrics  informs deployer.build : FastPipe under OverrideChan
  ci.log      informs deployer.build : Telemetry
}
`;

  const prog = parse(src);
  assert.equal(prog.edges.length, 2);
  assert.equal(prog.edges[0]!.name, "FastPipe");
  assert.equal(prog.edges[1]!.name, "Telemetry");

  const checked = check(prog);
  const errs = checked.diagnostics.filter((d) => d.severity === "error");
  assert.deepEqual(errs, [], `Unexpected check errors: ${errs.map((e) => e.message).join("; ")}`);

  const flow = checked.program.flows[0]!;
  assert.equal(flow.nodes.length, 3);
  assert.deepEqual(flow.nodes[0]!.capAttenuation, { shAllow: ["npm"], fsReadOnly: ["src/**"] });
  assert.deepEqual(flow.nodes[1]!.capAttenuation, { webAllow: ["https://deploy.acme.dev/**"] });
  assert.equal(flow.nodes[2]!.replicas, "auto");
  assert.deepEqual(flow.nodes[2]!.capAttenuation, { netListen: ["0.0.0.0:8080"], fsReadOnly: ["dist/**"] });

  assert.equal(flow.wires[0]!.edgeTypeName, "FastPipe");
  assert.equal(flow.wires[1]!.edgeTypeName, "FastPipe");
  assert.equal(flow.wires[1]!.policyRef?.name, "OverrideChan");

  // Verify resolveEdgeConfig precedence: : EdgeType base, under Policy overrides
  const runner = new FlowRunner(checked.program);
  const q0 = runner.queues.find((q) => q.wireIndex === 0)!;
  assert.equal(q0.cap, 256);
  assert.equal(q0.overflow, "block");
  const q1 = runner.queues.find((q) => q.wireIndex === 1)!;
  assert.equal(q1.cap, 12);
  assert.equal(q1.overflow, "drop_newest");
  const q2 = runner.queues.find((q) => q.wireIndex === 2)!;
  assert.equal(q2.cap, 32);
  assert.equal(q2.overflow, "drop_oldest");

  assert.ok(runner.nodes.get("workers")!.replicas >= 1);
  assert.equal(resolveReplicaCount("auto", 6), 6);
  assert.ok(runner.summary().mermaid.includes("xauto"));
});

test("2. Issue #19 Phase 1: per-node with { sh: sh.allow([...]) } & fs.readonly(...) deny unauthorized commands and paths", () => {
  const src = `
use sh, fs

machine Runner {
  state idle {
    on runAllowed() {
      r = $\`npm --version\`
      -> done(r.stdout)
    }
    on runDenied() {
      r = $\`curl https://example.com\`
      -> done(r.stdout)
    }
    on readAllowed() {
      f = fs.read("src/a.txt")
      -> done(f.text)
    }
    on readDenied() {
      f = fs.read("secret.txt")
      -> done(f.text)
    }
    on writeDenied() {
      fs.write("src/a.txt", "pwned")
      -> done("bad")
    }
  }
  final state done(out: str)
}

flow Guarded {
  ci = Runner() under caps(sh: sh.allow(["npm"]), fs: fs.readonly("src/**"))
}
`;

  const dir = mkdtempSync(join(tmpdir(), "verin-cap-att-"));
  try {
    execFileSync("mkdir", ["-p", join(dir, "src")]);
    writeFileSync(join(dir, "src/a.txt"), "hello-src");
    writeFileSync(join(dir, "secret.txt"), "top-secret");

    const checked = check(parse(src));
    assert.equal(checked.diagnostics.filter((d) => d.severity === "error").length, 0);

    // Allowed shell command succeeds (mocked)
    const rOk = new FlowRunner(checked.program, undefined, {
      cwd: dir,
      shMocks: { "npm --version": { ok: true, code: 0, stdout: "10.0.0\n", stderr: "" } },
    });
    rOk.send("ci", { name: "runAllowed", args: [] });
    assert.equal(rOk.summary().nodes.ci.output, "10.0.0\n");

    // Disallowed shell command throws capability denial (even if mocked!)
    const rDenySh = new FlowRunner(checked.program, undefined, {
      cwd: dir,
      shMocks: { "curl https://example.com": { ok: true, code: 0, stdout: "nope", stderr: "" } },
    });
    assert.throws(
      () => rDenySh.send("ci", { name: "runDenied", args: [] }),
      /Capability denied: shell command 'curl' blocked by 'under caps\(sh: sh\.allow\(\.\.\.\)\)'/,
    );

    // Allowed fs.read inside src/** succeeds
    const rReadOk = new FlowRunner(checked.program, undefined, { cwd: dir });
    rReadOk.send("ci", { name: "readAllowed", args: [] });
    assert.equal(rReadOk.summary().nodes.ci.output, "hello-src");

    // Disallowed fs.read outside src/** fails
    const rReadDeny = new FlowRunner(checked.program, undefined, { cwd: dir });
    assert.throws(
      () => rReadDeny.send("ci", { name: "readDenied", args: [] }),
      /Capability denied: path 'secret\.txt' blocked by 'under caps\(fs: fs\.readonly\(\.\.\.\)\)'/,
    );

    // Disallowed fs.write inside src/** fails because fs.readonly enforces ro mode
    const rWriteDeny = new FlowRunner(checked.program, undefined, { cwd: dir });
    assert.throws(
      () => rWriteDeny.send("ci", { name: "writeDenied", args: [] }),
      /Capability denied: fs\.write blocked by 'under caps\(fs: "ro"\)'/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("3. Issue #19 Phase 1: checker rejects malformed with { ... } attenuation and unknown edge types", () => {
  const badSrc = `
machine M { state s { on go() -> done } final state done }
flow F {
  a = M() under caps(sh: sh.bogus("x"), nope: nope.allow("y"))
  a.out feeds a.go : MissingEdge
}
`;
  const checked = check(parse(badSrc));
  const msgs = checked.diagnostics.filter((d) => d.severity === "error").map((d) => d.message);
  assert.ok(msgs.some((m) => m.includes("Unsupported 'under caps(...)' capability attenuation 'sh.bogus'")), msgs.join("\n"));
  assert.ok(msgs.some((m) => m.includes("Unsupported 'under caps(...)' capability attenuation 'nope.allow'")), msgs.join("\n"));
  assert.ok(msgs.some((m) => m.includes("Unknown edge type 'MissingEdge'")), msgs.join("\n"));
});

test("4. Issue #19 Phase 1: git.diff(base, head) works in JS host, native verin_posix.c, and LSP completions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "verin-git-diff-"));
  const binPath = join(dir, "git_diff_bin");
  try {
    const git = (args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    git(["init", "-q"]);
    git(["config", "user.name", "Test"]);
    git(["config", "user.email", "test@example.com"]);
    writeFileSync(join(dir, "file.txt"), "line1\n");
    git(["add", "file.txt"]);
    git(["commit", "-q", "-m", "c1"]);
    const baseSha = git(["rev-parse", "HEAD"]).trim();

    writeFileSync(join(dir, "file.txt"), "line1\nline2\n");
    git(["add", "file.txt"]);
    git(["commit", "-q", "-m", "c2"]);
    const headSha = git(["rev-parse", "HEAD"]).trim();

    writeFileSync(join(dir, "file.txt"), "line1\nline2\nline3\n");

    const src = `
use git

var d0: str = ""
var d1: str = ""
var d2: str = ""
var sha: str = ""

view getD0(): str = d0
view getD1(): str = d1
view getD2(): str = d2
view getSha(): str = sha

state ready {
  on run(a: str, b: str) {
    d0 = git.diff()
    d1 = git.diff(a)
    d2 = git.diff(a, b)
    sha = git.sha()
    -> done
  }
}
final state done
`;
    const compiled = compile(src);
    const live = createLiveMachine(compiled.wasm, {}, { cwd: dir });
    live.step({ name: "run", args: [baseSha, headSha] });
    const d0 = String(live.view("getD0"));
    const d1 = String(live.view("getD1"));
    const d2 = String(live.view("getD2"));
    assert.ok(d0.includes("+line3"), `expected +line3 in git.diff(), got: ${d0}`);
    assert.ok(d1.includes("+line2") && d1.includes("+line3"), `expected +line2/+line3 in git.diff(base), got: ${d1}`);
    assert.ok(d2.includes("+line2") && !d2.includes("+line3"), `expected +line2 only in git.diff(base, head), got: ${d2}`);
    assert.equal(String(live.view("getSha")), headSha);

    // Native parity via VERIN_CAP_GIT in runtime/verin_posix.c!
    await buildNativeBinary(compiled.checked, {
      mode: "fast",
      kind: "exe",
      outPath: binPath,
      allowCapabilities: ["git"],
    });
    const natOut = JSON.parse(
      execFileSync(binPath, ["--event", `run:${baseSha},${headSha}`, "--view", "getD2"], { cwd: dir, encoding: "utf8" }).trim(),
    );
    assert.equal(natOut, d2);
    const natSha = JSON.parse(
      execFileSync(binPath, ["--event", `run:${baseSha},${headSha}`, "--view", "getSha"], { cwd: dir, encoding: "utf8" }).trim(),
    );
    assert.equal(natSha, headSha);

    // LSP completion detail matches 2-arg contract
    const lspSrc = `use git\nstate s { on go() { x = git. } }\n`;
    const srv = new LspServer(() => {});
    srv.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    srv.handleMessage({
      jsonrpc: "2.0",
      method: "textDocument/didOpen",
      params: { textDocument: { uri: "file:///git-test.verin", languageId: "verin", version: 1, text: lspSrc } },
    });
    const compResp = srv.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "textDocument/completion",
      params: { textDocument: { uri: "file:///git-test.verin" }, position: { line: 1, character: 28 } },
    }) as { result?: Array<{ label: string; detail?: string }> };
    const diffComp = (compResp.result ?? []).find((c) => c.label === "diff");
    assert.ok(diffComp, "expected git.diff completion");
    assert.equal(diffComp!.detail, "git.diff(base?, head?) -> str");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
