import { readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, resolve } from "node:path";
import { compile, createLiveMachine, parse, resolveProgramImports, serveTcpFlow } from "../src/index.ts";

async function main() {
  console.log("=== StateScript v0.2 Performance Benchmark ===\n");

  // 1. LiveMachine raw WASM actor stepping
  const counterWasm = compile(`
var n = 0
state running {
  on inc(k) { n += k }
}
`).wasm;
  const live = createLiveMachine(counterWasm, {}, { recordJournal: false });
  const STEPS = 20_000;
  const tStep0 = performance.now();
  for (let i = 0; i < STEPS; i++) live.step({ name: "inc", args: [1] });
  const tStepSec = (performance.now() - tStep0) / 1000;
  console.log(
    `1. LiveMachine raw WASM steps:      ${Math.round(STEPS / tStepSec).toLocaleString()} steps/sec (${STEPS} in ${(tStepSec * 1000).toFixed(1)}ms)`,
  );

  // 2. Native WASM `fn` + pipeline data crunching
  const pipeWasm = compile(`
rows = 0..200 | map({ id: ., score: (. * 7) % 100 })
top = rows | where(.score >= 50) | select("id", "score") | sort(-.score) | take(10)
return top.len
`).wasm;
  const PIPE_RUNS = 200;
  const tPipe0 = performance.now();
  for (let i = 0; i < PIPE_RUNS; i++) createLiveMachine(pipeWasm, {}, { recordJournal: false });
  const tPipeSec = (performance.now() - tPipe0) / 1000;
  console.log(
    `2. 200-row WASM pipe (map+where+select+sort+take): ${Math.round(PIPE_RUNS / tPipeSec).toLocaleString()} runs/sec (${(tPipeSec * 1000 / PIPE_RUNS).toFixed(2)}ms/run)`,
  );

  // 3. Flow-backed TCP Actor HTTP/1.1 Server (10 concurrent keep-alive sockets)
  const actorPath = resolve(import.meta.dirname, "../examples/13-actor-http-server.st");
  const prog = resolveProgramImports(parse(readFileSync(actorPath, "utf8")), { baseDir: dirname(actorPath) });
  const srv = await serveTcpFlow(prog, { port: 0 });
  try {
    const benchHttp = async (path: string, totalReqs: number, concurrency: number) => {
      const reqBuf = Buffer.from(`GET ${path} HTTP/1.1\r\nHost: localhost\r\n\r\n`);
      const perConn = Math.floor(totalReqs / concurrency);
      const t0 = performance.now();
      await Promise.all(
        Array.from({ length: concurrency }, () =>
          new Promise<void>((resolveConn, rejectConn) => {
            const sock = createConnection({ host: "127.0.0.1", port: srv.port });
            let done = 0;
            let buf = "";
            const sendNext = () => {
              if (done >= perConn) {
                sock.end();
                resolveConn();
                return;
              }
              sock.write(reqBuf);
            };
            sock.setEncoding("utf8");
            sock.on("connect", sendNext);
            sock.on("data", (chunk) => {
              buf += chunk;
              while (buf.includes("\r\n\r\n")) {
                const idx = buf.indexOf("\r\n\r\n");
                const head = buf.slice(0, idx);
                const m = head.match(/Content-Length:\s*(\d+)/i);
                const cl = m ? Number(m[1]) : 0;
                if (buf.length < idx + 4 + cl) break;
                buf = buf.slice(idx + 4 + cl);
                done++;
                sendNext();
              }
            });
            sock.on("error", rejectConn);
          }),
        ),
      );
      const sec = (performance.now() - t0) / 1000;
      return { total: perConn * concurrency, sec, rps: Math.round((perConn * concurrency) / sec) };
    };

    const ping = await benchHttp("/ping", 2000, 10);
    const hits = await benchHttp("/hits", 2000, 10);
    console.log(
      `3. HTTP/1.1 TCP stateless /ping:    ${ping.rps.toLocaleString()} req/s (${ping.total} reqs in ${(ping.sec * 1000).toFixed(0)}ms)`,
    );
    console.log(
      `4. HTTP/1.1 3-Actor Flow /hits:     ${hits.rps.toLocaleString()} req/s (${hits.total} reqs in ${(hits.sec * 1000).toFixed(0)}ms)`,
    );
  } finally {
    await srv.close();
  }
}

main();
