#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { compile, initMachine, stepMachine, readManifest, type Snapshot } from "./index.ts";

function usage(): never {
  console.error(
    [
      "Usage:",
      "  statescript run <file.st> [--input k=v] [--snapshot file.json] [--event name[:arg1,arg2]]",
      "  statescript check <file.st>",
      "  statescript compile <file.st> -o <out.wasm>",
      "  statescript diagram <file.st>",
      "  statescript inspect <file.wasm>",
    ].join("\n"),
  );
  process.exit(1);
}

const args = process.argv.slice(2);
const cmd = args[0];
const file = args[1];
if (!cmd || !file) usage();

function parseScalar(raw: string): unknown {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (raw === "null") return null;
  if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
  return raw;
}

if (cmd === "check") {
  const src = readFileSync(file, "utf8");
  const { checked } = compile(src);
  console.log(JSON.stringify({ ok: true, manifest: checked.manifest, warnings: checked.diagnostics }, null, 2));
} else if (cmd === "diagram") {
  const src = readFileSync(file, "utf8");
  const { mermaid } = compile(src);
  process.stdout.write(mermaid);
} else if (cmd === "compile") {
  const outIdx = args.indexOf("-o");
  const outPath = outIdx >= 0 ? args[outIdx + 1] : file.replace(/\.st$/, ".wasm");
  const src = readFileSync(file, "utf8");
  const { wasm } = compile(src);
  writeFileSync(outPath, wasm);
  console.log(`Compiled ${file} -> ${outPath} (${wasm.byteLength} bytes)`);
} else if (cmd === "inspect") {
  const bytes = new Uint8Array(readFileSync(file));
  console.log(JSON.stringify(readManifest(bytes), null, 2));
} else if (cmd === "run") {
  const src = readFileSync(file, "utf8");
  const { wasm } = compile(src);

  const inputs: Record<string, unknown> = {};
  let snapshotPath: string | undefined;
  let eventSpec: string | undefined;

  for (let i = 2; i < args.length; i++) {
    if (args[i] === "--input" && args[i + 1]) {
      const kv = args[++i];
      const eq = kv.indexOf("=");
      if (eq > 0) inputs[kv.slice(0, eq)] = parseScalar(kv.slice(eq + 1));
    } else if (args[i] === "--snapshot" && args[i + 1]) {
      snapshotPath = args[++i];
    } else if (args[i] === "--event" && args[i + 1]) {
      eventSpec = args[++i];
    }
  }

  let res;
  if (eventSpec && snapshotPath) {
    const saved = JSON.parse(readFileSync(snapshotPath, "utf8")) as Snapshot;
    const colon = eventSpec.indexOf(":");
    const name = colon >= 0 ? eventSpec.slice(0, colon) : eventSpec;
    const evArgs = colon >= 0 ? eventSpec.slice(colon + 1).split(",").map(parseScalar) : [];
    res = stepMachine(wasm, saved, { name, args: evArgs }, {
      onPtyWrite: (chunk) => process.stdout.write(chunk),
    });
  } else {
    res = initMachine(wasm, inputs, {
      onPtyWrite: (chunk) => process.stdout.write(chunk),
    });
  }

  if (snapshotPath) {
    writeFileSync(snapshotPath, JSON.stringify(res.snapshot, null, 2));
  }

  if (res.refused) {
    console.error(JSON.stringify({ refused: res.refused }, null, 2));
    process.exit(2);
  }
  if (res.done && res.output !== undefined && res.ptyOutput === "") {
    console.log(typeof res.output === "string" ? res.output : JSON.stringify(res.output, null, 2));
  } else if (!res.done) {
    console.log(JSON.stringify({ pausedIn: res.snapshot.state, waiting: res.snapshot.waiting }, null, 2));
  }
} else {
  usage();
}
