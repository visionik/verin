import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export type InitTemplateName = "mcp-sandbox" | "durable-workflow" | "binary-protocol" | "scxml-statechart";

export interface InitTemplateFile {
  path: string;
  content: string;
}

export interface InitTemplate {
  name: InitTemplateName;
  description: string;
  files: InitTemplateFile[];
  nextSteps: string[];
}

export const INIT_TEMPLATES: Record<InitTemplateName, InitTemplate> = {
  "mcp-sandbox": {
    name: "mcp-sandbox",
    description: "Read-only capability-sandboxed Verin Code-Mode MCP server + verified audit script",
    files: [
      {
        path: "audit.verin",
        content: `// Read-only sandboxed workspace audit script (Verin Code-Mode)
use fs

policy roAudit = budget(fuel: 50000, calls: 200, time: 5s), caps(fs: "ro")

fn summarize(text: str) {
  lines = text.split("\\n")
  todos = 0
  for line in lines {
    if line.has("TODO") || line.has("FIXME") {
      todos = todos + 1
    }
  }
  return { lines: lines.len, todos: todos }
}

test "audit executes under read-only fs policy" {
  run = start
  assert run.done == true
}

return under roAudit {
  fs.glob("**/*.verin")
    |> map(fs.read(.))
    |> map({ path: .path, lines: .lines, bytes: .bytes })
    |> take(10)
}
`,
      },
      {
        path: ".mcp.json",
        content:
          JSON.stringify(
            {
              mcpServers: {
                verin: {
                  command: "npx",
                  args: ["-y", "verin-lang", "mcp", "--stdio", "--root", ".", "--caps", "fs:ro", "--fuel", "500000"],
                },
              },
            },
            null,
            2,
          ) + "\n",
      },
      {
        path: "README.md",
        content: `# Verin MCP Code-Mode Sandbox

This starter configures a read-only Verin Code-Mode MCP server so AI agents execute compact \`.verin\` scripts inside a fuel-metered WebAssembly sandbox instead of flooding the context window with raw files.

## Quickstart

\`\`\`bash
# 1. Run inline tests
npx verin test audit.verin

# 2. Execute the read-only audit locally
npx verin run audit.verin

# 3. Start the MCP server (HTTP or stdio via .mcp.json)
npx verin mcp --http --port 3100 --root . --caps fs:ro
\`\`\`
`,
      },
    ],
    nextSteps: [
      "npx verin test audit.verin",
      "npx verin run audit.verin",
      "npx verin mcp --http --port 3100 --root . --caps fs:ro",
    ],
  },

  "durable-workflow": {
    name: "durable-workflow",
    description: "Formally verified durable statechart ready for `verin worker` on SQLite",
    files: [
      {
        path: "workflow.verin",
        content: `// Formally verified durable approval workflow
version "1.0.0"

var approver: str = ""
var approved: bool = false

view status() {
  return { approved: approved, approver: approver }
}

invariant !(inState(deployed) && !approved)
eventually inState(deployed) || inState(rejected) || inState(expired)

state review {
  on approve(who: str) {
    approver = who
    approved = true
    -> deploying
  }
  on reject() -> rejected
  after 24h -> expired
}

state deploying {
  on complete() -> deployed
  on fail() -> rejected
}

final state deployed
final state rejected
final state expired

test "approval reaches deployed and keeps invariant" {
  run = start
  run.send(approve("alice"))
  assert run.state == "deploying"
  run.send(complete)
  assert run.state == "deployed"
  assert run.status().approved == true
}

test "rejection terminates cleanly" {
  run = start
  run.send(reject)
  assert run.state == "rejected"
}
`,
      },
      {
        path: "README.md",
        content: `# Verin Durable Workflow Starter

This starter defines a formally verified approval workflow with invariants, liveness guarantees, and durable timers backed by \`verin worker\` (zero-dep SQLite).

## Quickstart

\`\`\`bash
# 1. Run inline tests and bounded model checking
npx verin test workflow.verin
npx verin verify workflow.verin

# 2. Start the durable SQLite worker + HTTP API
npx verin worker workflow.verin --db ./verin.db --port 8090 --verify

# 3. Spawn, drive, inspect, and cryptographically audit an instance
npx verin spawn workflow --db ./verin.db --id deploy-1
npx verin send deploy-1 approve:alice --db ./verin.db --key k1
npx verin send deploy-1 complete --db ./verin.db --key k2
npx verin ps --db ./verin.db
npx verin replay deploy-1 --db ./verin.db
\`\`\`
`,
      },
    ],
    nextSteps: [
      "npx verin test workflow.verin",
      "npx verin verify workflow.verin",
      "npx verin worker workflow.verin --db ./verin.db --verify",
    ],
  },

  "binary-protocol": {
    name: "binary-protocol",
    description: "Verified binary protocol parser & state machine compiling to WASM Fast or LLVM native",
    files: [
      {
        path: "protocol.verin",
        content: `// Verified binary packet state machine
version "1.0.0"

var framesProcessed: int = 0
var lastOpcode: int = 0

view stats() {
  return { framesProcessed: framesProcessed, lastOpcode: lastOpcode }
}

fn decodeOpcode(b0: int, b1: int): int {
  hi = math.band(int(b0), 255)
  lo = math.band(int(b1), 255)
  return math.bor(math.bshl(hi, 8), lo)
}

invariant framesProcessed >= 0 && framesProcessed <= 4
eventually inState(closed)

state open {
  on packet(hi: int, lo: int) when framesProcessed < 4 {
    lastOpcode = decodeOpcode(hi, lo)
    framesProcessed = framesProcessed + 1
  }
  on close() -> closed
}

final state closed

test "decodes big-endian 16-bit opcode and closes cleanly" {
  run = start
  run.send(packet(1, 44))
  assert run.stats().lastOpcode == 300
  assert run.stats().framesProcessed == 1
  run.send(close)
  assert run.state == "closed"
}
`,
      },
      {
        path: "README.md",
        content: `# Verin Binary Protocol Starter

This starter defines a verified binary protocol state machine that compiles to sandboxed WASM Fast (\`wasm-rt\`) or LLVM Full-LTO native binaries.

## Quickstart

\`\`\`bash
# 1. Run inline tests and model checker
npx verin test protocol.verin
npx verin verify protocol.verin

# 2. Generate a Mermaid statechart diagram
npx verin diagram protocol.verin

# 3. Compile to zero-clang i64 WASM Fast or native LLVM
npx verin compile protocol.verin --target wasm-rt --mode fast -o protocol.wasm
\`\`\`
`,
      },
    ],
    nextSteps: [
      "npx verin test protocol.verin",
      "npx verin verify protocol.verin",
      "npx verin compile protocol.verin --target wasm-rt --mode fast -o protocol.wasm",
    ],
  },

  "scxml-statechart": {
    name: "scxml-statechart",
    description: "W3C SCXML hierarchical statechart with compound states, history, raise, and packed bitsets",
    files: [
      {
        path: "statechart.verin",
        content: `// W3C SCXML hierarchical statechart with compound states, history, raise, and packed bitset
version "1.0.0"

bitset Checks : u8 { built, tested, approved }

var checks: Checks = Checks.NONE
var pauses: int = 0

view summary() {
  return { raw: checks.raw(), ready: checks.all(), pauses: pauses }
}

invariant pauses >= 0 && pauses <= 2
invariant !(in(released) && !checks.all())
eventually in(released) || in(cancelled)

initial state pipeline {
  history
  deepHistory

  initial state build {
    on build_ok {
      checks.built = true
      -> verify
    }
    on build_fail {
      raise err.build()
    }
  }

  state verify {
    on checks_ok {
      checks.tested = true
      checks.approved = true
    }
    always when checks.all() -> ready
  }

  final state ready

  on done -> released
  on err.* -> cancelled
  on pause when pauses < 2 {
    pauses += 1
    -> paused
  }
  on cancel -> cancelled
}

state paused {
  on resume -> pipeline.history
  on resume_deep -> pipeline.deepHistory
  on cancel -> cancelled
  after 24h -> cancelled
}

final state released
final state cancelled

test "pipeline pauses, resumes via history, and releases when all checks pass" {
  run = start
  assert run.state == "pipeline.build"
  run.send(build_ok)
  assert run.state == "pipeline.verify"
  run.send(pause)
  assert run.state == "paused"
  run.send(resume)
  assert run.state == "pipeline.verify"
  run.send(checks_ok)
  assert run.state == "released"
  assert run.summary.ready == true
}

test "wildcard error aborts from any pipeline substep" {
  run = start
  run.send(err.network)
  assert run.state == "cancelled"
}
`,
      },
      {
        path: "README.md",
        content: `# Verin SCXML Hierarchical Statechart Starter

This starter uses v0.6.0 W3C SCXML compound states, shallow and deep history, prefix wildcard error handlers (\`on err.*\`), and packed \`bitset\` flags, all exhaustively verified by \`verin verify\`.

## Quickstart

\`\`\`bash
# 1. Run inline tests
npx verin test statechart.verin

# 2. Exhaustively verify safety invariants and liveness
npx verin verify statechart.verin --explain

# 3. Inspect a step-by-step execution trace
npx verin trace statechart.verin --event build_ok --event pause --event resume --event checks_ok

# 4. Generate a Mermaid statechart diagram
npx verin diagram statechart.verin
\`\`\`
`,
      },
    ],
    nextSteps: [
      "npx verin test statechart.verin",
      "npx verin verify statechart.verin --explain",
      "npx verin trace statechart.verin --event build_ok --event pause --event resume --event checks_ok",
    ],
  },
};

export interface InitProjectOptions {
  template?: InitTemplateName;
  dir?: string;
  force?: boolean;
}

export interface InitProjectResult {
  template: InitTemplateName;
  dir: string;
  created: string[];
  skipped: string[];
  nextSteps: string[];
}

export function initProject(options: InitProjectOptions = {}): InitProjectResult {
  const templateName = options.template ?? "mcp-sandbox";
  const tpl = INIT_TEMPLATES[templateName];
  if (!tpl) {
    throw new Error(
      `Unknown template '${templateName}'. Available templates: ${Object.keys(INIT_TEMPLATES).join(", ")}`,
    );
  }
  const targetDir = resolve(options.dir ?? ".");
  mkdirSync(targetDir, { recursive: true });

  const created: string[] = [];
  const skipped: string[] = [];
  for (const f of tpl.files) {
    const abs = join(targetDir, f.path);
    if (existsSync(abs) && !options.force) {
      skipped.push(f.path);
      continue;
    }
    writeFileSync(abs, f.content, "utf8");
    created.push(f.path);
  }

  return {
    template: templateName,
    dir: targetDir,
    created,
    skipped,
    nextSteps: tpl.nextSteps,
  };
}
