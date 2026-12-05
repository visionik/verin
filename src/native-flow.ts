import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  Expr,
  FlowDecl,
  FlowEdgeDecl,
  NodeCapAttenuation,
  Program,
  SemanticEdgeVerb,
} from "./ast.ts";
import { check, lowerNodeCapAttenuation, type CheckedProgram, type Diagnostic } from "./checker.ts";
import { buildIr, type IrModule } from "./ir.ts";
import { emitCHeader, emitLlvm, isOptBetEnabled, normalizeSymbolPrefix, type EmitLlvmOptions } from "./llvm-emit.ts";
import { buildPolicyTable, type PolicyTable } from "./policy.ts";
import {
  detectLlvmToolchain,
  getDefaultRuntimeCacheDir,
  resolveBuildProfile,
  resolveLtoMode,
  type LtoMode,
  type NativeBuildOptions,
  type NativeBuildResult,
  type NativeOptLevel,
} from "./native-build.ts";

const RUNTIME_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "runtime");

const NATIVE_FLOW_POSIX_CAP_BITS: Record<string, { macro: string; bit: number }> = {
  os: { macro: "VERIN_CAP_OS", bit: 1 << 0 },
  fs: { macro: "VERIN_CAP_FS", bit: 1 << 1 },
  net: { macro: "VERIN_CAP_NET", bit: 1 << 2 },
  proc: { macro: "VERIN_CAP_PROC", bit: 1 << 3 },
  git: { macro: "VERIN_CAP_GIT", bit: 1 << 4 },
  sh: { macro: "VERIN_CAP_SH", bit: 1 << 5 },
};

export interface NativeFlowBuildOptions extends Omit<NativeBuildOptions, "kind" | "driverCSource" | "symbolPrefix"> {
  /** Flow name to compile (defaults to the first `flow` declared in the program). */
  flowName?: string;
}

export interface NativeFlowBuildResult extends NativeBuildResult {
  flowName: string;
  machines: Array<{ name: string; prefix: string; llBytes: number }>;
  nodes: string[];
}

function cEscape(s: string): string {
  return s
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
}

function evalConstExpr(expr: Expr): unknown {
  switch (expr.kind) {
    case "int":
    case "float":
    case "bool":
      return expr.value;
    case "null":
      return null;
    case "raw":
    case "bytes":
      return expr.value;
    case "string":
      return expr.parts.map((p) => (p.kind === "text" ? p.value : "")).join("");
    case "list":
      return expr.items.map((it) => evalConstExpr(it));
    case "record": {
      const rec: Record<string, unknown> = {};
      for (const ent of expr.entries) rec[ent.key] = evalConstExpr(ent.value);
      return rec;
    }
    default:
      return undefined;
  }
}

function resolveFlowEdgeConfig(
  wire: FlowEdgeDecl,
  edgeDefs: Map<string, Array<{ key: string; value: Expr }>>,
  policyTable: PolicyTable,
): { cap: number; overflow: "block" | "drop_oldest" | "drop_newest"; max: number } {
  const out: Record<string, unknown> = {};
  if (wire.edgeTypeName) {
    for (const ent of edgeDefs.get(wire.edgeTypeName) ?? []) {
      out[ent.key === "buffer" ? "cap" : ent.key] = evalConstExpr(ent.value);
    }
  }
  if (wire.policyRef) {
    const resolved = policyTable.resolveRefAs(wire.policyRef, "channel");
    if (resolved) {
      for (const [k, v] of Object.entries(resolved.args)) {
        out[k === "buffer" ? "cap" : k] = evalConstExpr(v.value);
      }
    }
    const sup = policyTable.resolveRefAs(wire.policyRef, "supervise");
    if (sup) {
      for (const [k, v] of Object.entries(sup.args)) {
        out[k] = evalConstExpr(v.value);
      }
    }
  }
  for (const c of wire.config) {
    out[c.key === "buffer" ? "cap" : c.key] = evalConstExpr(c.value);
  }
  const cap = Math.max(1, Math.min(4096, Number(out.cap ?? 64) | 0));
  const rawOv = out.overflow;
  const overflow: "block" | "drop_oldest" | "drop_newest" =
    rawOv === "block" || rawOv === "drop_oldest" || rawOv === "drop_newest"
      ? rawOv
      : wire.verb === "informs"
        ? "drop_oldest"
        : "block";
  const max = Math.max(0, Number(out.max ?? 3) | 0);
  return { cap, overflow, max };
}

interface CompiledFlowMachine {
  name: string;
  prefix: string;
  checked: CheckedProgram;
  ir: IrModule;
  headerFile: string;
  llPath: string;
  llBytes: number;
}

interface ResolvedFlowNode {
  index: number;
  name: string;
  machineIdx: number;
  replicasSpec: number; // 0 = auto, >=1 = fixed
  dormantInit: boolean;
  gateSources: string[]; // unique "fromNode.fromPort" keys
  wireMaxRestarts: number;
  inputsJson: string;
  capAttenuation?: NodeCapAttenuation;
  mailboxCap: number;
}

interface ResolvedFlowWire {
  fromNodeIdx: number;
  fromPort: string;
  toNodeIdx: number;
  toPort: string;
  verb: SemanticEdgeVerb;
  cap: number;
  overflow: "block" | "drop_oldest" | "drop_newest";
  gateBit: number; // -1 if not a gate wire
}

function verbToEnum(v: SemanticEdgeVerb): string {
  switch (v) {
    case "feeds": return "VERB_FEEDS";
    case "informs": return "VERB_INFORMS";
    case "gates": return "VERB_GATES";
    case "triggers": return "VERB_TRIGGERS";
    case "cancels": return "VERB_CANCELS";
    case "supervises": return "VERB_SUPERVISES";
    case "compensates": return "VERB_COMPENSATES";
    case "exchanges": return "VERB_EXCHANGES";
  }
}

function overflowToEnum(o: "block" | "drop_oldest" | "drop_newest"): string {
  if (o === "drop_oldest") return "OV_DROP_OLDEST";
  if (o === "drop_newest") return "OV_DROP_NEWEST";
  return "OV_BLOCK";
}

function emitFlowSupervisorC(params: {
  flow: FlowDecl;
  machines: CompiledFlowMachine[];
  nodes: ResolvedFlowNode[];
  wires: ResolvedFlowWire[];
  fastMode: boolean;
}): string {
  const { flow, machines, nodes, wires, fastMode } = params;

  const includes = machines.map((m) => `#include "${m.headerFile}"`).join("\n");

  // Per-machine state/event tables and vtables
  const machineDecls = machines
    .map((m, idx) => {
      const stateEntries = m.ir.states
        .map((s) => `  { ${s.id}, "${cEscape(s.name)}" },`)
        .join("\n");
      const eventEntries = m.ir.events
        .map((e) => `  { ${e.id}, "${cEscape(e.name)}" },`)
        .join("\n");
      const tickEv = m.ir.events.find((e) => e.name === "tick");
      return `
static const NamedId M${idx}_STATES[] = {
${stateEntries}
  { -1, NULL }
};
static const NamedId M${idx}_EVENTS[] = {
${eventEntries}
  { -1, NULL }
};
static VerinMachine* m${idx}_new(int32_t fuel, uint8_t fast) { return ${m.prefix}machine_new(fuel, fast); }
static void m${idx}_start(VerinMachine* m) { ${m.prefix}machine_start(m); }
static void m${idx}_cancel(VerinMachine* m) { ${m.prefix}machine_cancel(m); }
static int32_t m${idx}_step(VerinMachine* m, int32_t ev, const VerinVal* args, int32_t argc) {
  return ${m.prefix}machine_step_fast(m, ev, args, argc);
}
static int32_t m${idx}_set_inputs(VerinMachine* m, const uint8_t* buf, size_t len) {
  return ${m.prefix}machine_set_inputs_json(m, buf, len);
}
static void m${idx}_free(VerinMachine* m) { ${m.prefix}machine_free(m); }
static const MachineVtable M${idx}_VT = {
  "${cEscape(m.name)}",
  m${idx}_new,
  m${idx}_start,
  m${idx}_cancel,
  m${idx}_step,
  m${idx}_set_inputs,
  m${idx}_free,
  M${idx}_STATES,
  M${idx}_EVENTS,
  ${tickEv ? tickEv.id : -1}
};`;
    })
    .join("\n");

  const vtableArray = machines.map((_, i) => `  &M${i}_VT`).join(",\n");

  // Per-node capability attenuation tables
  const capTables: string[] = [];
  const nodeCapRefs: string[] = [];
  for (const n of nodes) {
    const att = n.capAttenuation;
    if (!att) {
      nodeCapRefs.push("NULL");
      continue;
    }
    const i = n.index;
    const shArrName = att.shAllow && att.shAllow.length > 0 ? `CAP_SH_${i}` : "NULL";
    if (att.shAllow && att.shAllow.length > 0) {
      capTables.push(`static const char* const CAP_SH_${i}[] = { ${att.shAllow.map((s) => `"${cEscape(s)}"`).join(", ")} };`);
    }
    const fsRoName = att.fsReadOnly && att.fsReadOnly.length > 0 ? `CAP_FSRO_${i}` : "NULL";
    if (att.fsReadOnly && att.fsReadOnly.length > 0) {
      capTables.push(`static const char* const CAP_FSRO_${i}[] = { ${att.fsReadOnly.map((s) => `"${cEscape(s)}"`).join(", ")} };`);
    }
    const fsAllowName = att.fsAllow && att.fsAllow.length > 0 ? `CAP_FSAL_${i}` : "NULL";
    if (att.fsAllow && att.fsAllow.length > 0) {
      capTables.push(`static const char* const CAP_FSAL_${i}[] = { ${att.fsAllow.map((s) => `"${cEscape(s)}"`).join(", ")} };`);
    }
    const webAllowName = att.webAllow && att.webAllow.length > 0 ? `CAP_WEB_${i}` : "NULL";
    if (att.webAllow && att.webAllow.length > 0) {
      capTables.push(`static const char* const CAP_WEB_${i}[] = { ${att.webAllow.map((s) => `"${cEscape(s)}"`).join(", ")} };`);
    }
    let listenPort = 0;
    let listenDenied = 0;
    if (att.netListen !== undefined) {
      if (att.netListen.length === 0) {
        listenDenied = 1;
      } else {
        const first = att.netListen[0]!;
        const colon = first.lastIndexOf(":");
        const p = Number.parseInt(colon >= 0 ? first.slice(colon + 1) : first, 10);
        if (Number.isInteger(p) && p > 0) listenPort = p;
      }
    }
    capTables.push(`static const VerinCapAttenuation NODE_CAP_${i} = {
  ${shArrName}, ${att.shAllow?.length ?? 0}u, ${att.shAllow !== undefined ? 1 : 0}u,
  ${fsRoName}, ${att.fsReadOnly?.length ?? 0}u, ${att.fsReadOnly !== undefined ? 1 : 0}u,
  ${fsAllowName}, ${att.fsAllow?.length ?? 0}u, ${att.fsAllow !== undefined ? 1 : 0}u,
  ${webAllowName}, ${att.webAllow?.length ?? 0}u, ${att.webAllow !== undefined ? 1 : 0}u,
  ${listenPort}, ${listenDenied}u
};`);
    nodeCapRefs.push(`&NODE_CAP_${i}`);
  }

  const nodeSpecsC = nodes
    .map((n) => {
      const gateMask = n.gateSources.length >= 32 ? "0xffffffffu" : `${((1 << n.gateSources.length) - 1) >>> 0}u`;
      return `  { "${cEscape(n.name)}", ${n.machineIdx}, ${n.replicasSpec}, ${n.dormantInit ? 1 : 0}, ${gateMask}, ${n.wireMaxRestarts}, "${cEscape(n.inputsJson)}", ${nodeCapRefs[n.index]}, ${n.mailboxCap}u }`;
    })
    .join(",\n");

  const wireSpecsC =
    wires.length > 0
      ? wires
          .map(
            (w) =>
              `  { ${w.fromNodeIdx}, "${cEscape(w.fromPort)}", ${w.toNodeIdx}, "${cEscape(w.toPort)}", ${verbToEnum(w.verb)}, ${w.cap}u, ${overflowToEnum(w.overflow)}, ${w.gateBit} }`,
          )
          .join(",\n")
      : `  { -1, "", -1, "", VERB_FEEDS, 1u, OV_BLOCK, -1 }`;

  const sup = flow.supervise;
  const supEnabled = sup ? 1 : 0;
  const supStrategy =
    sup?.strategy === "oneForAll"
      ? "SUP_ONE_FOR_ALL"
      : sup?.strategy === "restForOne"
        ? "SUP_REST_FOR_ONE"
        : "SUP_ONE_FOR_ONE";
  const supMaxRestarts = sup ? sup.maxRestarts : 0;
  const supWindowMs = sup ? sup.windowMs : 10000;
  const supEscalate =
    sup?.onEscalate === "drain"
      ? "ESC_DRAIN"
      : sup?.onEscalate === "ignore"
        ? "ESC_IGNORE"
        : "ESC_HALT";

  return `/* Generated by Verin Native Flow Supervisor (#19 Phase 3) */
#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <pthread.h>
#include <setjmp.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#include "verin_rt.h"
${includes}

typedef struct { int32_t id; const char* name; } NamedId;

typedef struct {
  const char* name;
  VerinMachine* (*new_fn)(int32_t, uint8_t);
  void (*start_fn)(VerinMachine*);
  void (*cancel_fn)(VerinMachine*);
  int32_t (*step_fn)(VerinMachine*, int32_t, const VerinVal*, int32_t);
  int32_t (*set_inputs_fn)(VerinMachine*, const uint8_t*, size_t);
  void (*free_fn)(VerinMachine*);
  const NamedId* states;
  const NamedId* events;
  int32_t tick_event_id;
} MachineVtable;

${machineDecls}

static const MachineVtable* const MACHINES[] = {
${vtableArray}
};

typedef enum {
  VERB_FEEDS = 0,
  VERB_INFORMS = 1,
  VERB_GATES = 2,
  VERB_TRIGGERS = 3,
  VERB_CANCELS = 4,
  VERB_SUPERVISES = 5,
  VERB_COMPENSATES = 6,
  VERB_EXCHANGES = 7
} FlowVerb;

typedef enum {
  OV_BLOCK = 0,
  OV_DROP_OLDEST = 1,
  OV_DROP_NEWEST = 2
} FlowOverflow;

typedef enum {
  SUP_ONE_FOR_ONE = 0,
  SUP_ONE_FOR_ALL = 1,
  SUP_REST_FOR_ONE = 2
} SupStrategy;

typedef enum {
  ESC_HALT = 0,
  ESC_DRAIN = 1,
  ESC_IGNORE = 2
} SupEscalate;

typedef struct {
  const char* name;
  int machine_idx;
  int replicas_spec; /* 0 = auto */
  int dormant_init;
  uint32_t gate_all_mask;
  int wire_max_restarts;
  const char* inputs_json;
  const VerinCapAttenuation* cap_att;
  uint32_t mailbox_cap;
} NodeSpec;

typedef struct {
  int from_node;
  const char* from_port;
  int to_node;
  const char* to_port;
  FlowVerb verb;
  uint32_t cap;
  FlowOverflow overflow;
  int gate_bit;
} WireSpec;

${capTables.join("\n")}

#define FLOW_NAME "${cEscape(flow.name)}"
#define NODE_COUNT ${nodes.length}
#define WIRE_COUNT ${wires.length}
#define SUP_ENABLED ${supEnabled}
#define SUP_STRATEGY ${supStrategy}
#define SUP_MAX_RESTARTS ${supMaxRestarts}
#define SUP_WINDOW_MS ${supWindowMs}
#define SUP_ESCALATE ${supEscalate}
#define DEFAULT_FAST_MODE ${fastMode ? 1 : 0}

static const NodeSpec NODE_SPECS[NODE_COUNT] = {
${nodeSpecsC}
};

static const WireSpec WIRE_SPECS[WIRE_COUNT > 0 ? WIRE_COUNT : 1] = {
${wireSpecsC}
};

typedef struct {
  char event[128];
  uint32_t argc;
  VerinVal args[8];
  uint8_t is_restart;
} FlowMsg;

typedef struct {
  int node_idx;
  int replica_idx;
  VerinMachine* m;
  VerinCancelToken cancel_tok;
  bool booted;
  bool cancelled;
  bool done;
  int restarts;
  int32_t last_state_id;
  char last_output_json[4096];
  pthread_t tid;
  bool thread_started;

  /* Bounded per-actor mailbox (strict lock order: g_sched_mu -> mb_mu) */
  pthread_mutex_t mb_mu;
  pthread_cond_t mb_not_empty;
  pthread_cond_t mb_not_full;
  FlowMsg* ring;
  uint32_t cap;
  uint32_t head;
  uint32_t len;
  bool exit_flag;
} ActorInstance;

typedef struct {
  const NodeSpec* spec;
  ActorInstance* replicas;
  int replica_count;
  uint32_t rr_cursor;
  uint32_t gate_mask;
  bool dormant;
  bool cancelled;
  int restarts;
} NodeGroup;

static NodeGroup g_nodes[NODE_COUNT];
static pthread_mutex_t g_sched_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_sched_cv = PTHREAD_COND_INITIALIZER;
static int g_inflight = 0;
static uint64_t g_dropped_packets = 0;
static bool g_halted = false;
static bool g_draining = false;
static bool g_shutdown = false;
static bool g_run_ticks = false;
static int32_t g_fuel_limit = 1000000;
static uint8_t g_fast_mode = DEFAULT_FAST_MODE;
static int64_t g_restart_ts[256];
static int g_restart_ts_len = 0;
static volatile sig_atomic_t g_sig_stop = 0;

static void on_signal_stop(int sig) {
  (void)sig;
  g_sig_stop = 1;
}

static const char* find_state_name(const MachineVtable* vt, int32_t id) {
  for (int i = 0; vt->states[i].name; i++) {
    if (vt->states[i].id == id) return vt->states[i].name;
  }
  return "unknown";
}

static int32_t find_event_id(const MachineVtable* vt, const char* name) {
  for (int i = 0; vt->events[i].name; i++) {
    if (strcmp(vt->events[i].name, name) == 0) return vt->events[i].id;
  }
  char buf[160];
  size_t len = strlen(name);
  if (len >= sizeof(buf) - 3) len = sizeof(buf) - 3;
  memcpy(buf, name, len);
  buf[len] = '\\0';
  for (char* dot = strrchr(buf, '.'); dot && dot > buf; ) {
    dot[1] = '*';
    dot[2] = '\\0';
    for (int i = 0; vt->events[i].name; i++) {
      if (strcmp(vt->events[i].name, buf) == 0) return vt->events[i].id;
    }
    *dot = '\\0';
    dot = strrchr(buf, '.');
  }
  for (int i = 0; vt->events[i].name; i++) {
    if (strcmp(vt->events[i].name, "*") == 0) return vt->events[i].id;
  }
  return -1;
}

static int find_node_idx(const char* name) {
  for (int i = 0; i < NODE_COUNT; i++) {
    if (strcmp(NODE_SPECS[i].name, name) == 0) return i;
  }
  return -1;
}

static void release_msg_args(FlowMsg* msg) {
  for (uint32_t i = 0; i < msg->argc; i++) {
    verin_val_release(msg->args[i]);
    msg->args[i] = VERIN_NULL;
  }
  msg->argc = 0;
}

static void snapshot_actor_locked(ActorInstance* act, VerinMachine* m) {
  if (!m) return;
  VerinRtHeader* h = (VerinRtHeader*)m;
  act->last_state_id = h->state_id;
  act->done = h->done != 0;
  VerinVal j = verin_json_encode(h, h->output);
  VerinStr* s = (VerinStr*)(uintptr_t)(j & VERIN_PTR_MASK);
  size_t n = s->len < sizeof(act->last_output_json) - 1 ? s->len : sizeof(act->last_output_json) - 1;
  if (n > 0) memcpy(act->last_output_json, s->ptr, n);
  act->last_output_json[n] = '\\0';
}

static void cancel_all_actors_locked(void) {
  for (int i = 0; i < NODE_COUNT; i++) {
    NodeGroup* ng = &g_nodes[i];
    for (int r = 0; r < ng->replica_count; r++) {
      ActorInstance* act = &ng->replicas[r];
      verin_cancel_trigger(&act->cancel_tok, VERIN_CANCEL_CANCELLED);
      pthread_mutex_lock(&act->mb_mu);
      act->exit_flag = true;
      while (act->len > 0) {
        FlowMsg old = act->ring[act->head];
        act->head = (act->head + 1u) % act->cap;
        act->len--;
        release_msg_args(&old);
        if (g_inflight > 0) g_inflight--;
      }
      pthread_cond_broadcast(&act->mb_not_empty);
      pthread_cond_broadcast(&act->mb_not_full);
      pthread_mutex_unlock(&act->mb_mu);
    }
  }
}

static void cancel_node_group(int target_idx) {
  if (target_idx < 0 || target_idx >= NODE_COUNT) return;
  pthread_mutex_lock(&g_sched_mu);
  NodeGroup* ng = &g_nodes[target_idx];
  bool was_active = !ng->dormant && ng->gate_mask == ng->spec->gate_all_mask;
  ng->cancelled = true;
  for (int r = 0; r < ng->replica_count; r++) {
    ActorInstance* act = &ng->replicas[r];
    act->cancelled = true;
    /* Trigger VerinCancelToken IMMEDIATELY so in-flight poll()/subprocess reaps right now */
    verin_cancel_trigger(&act->cancel_tok, VERIN_CANCEL_CANCELLED);
    pthread_mutex_lock(&act->mb_mu);
    act->exit_flag = true;
    while (act->len > 0) {
      FlowMsg old = act->ring[act->head];
      act->head = (act->head + 1u) % act->cap;
      act->len--;
      release_msg_args(&old);
      if (was_active && g_inflight > 0) g_inflight--;
    }
    pthread_cond_broadcast(&act->mb_not_empty);
    pthread_cond_broadcast(&act->mb_not_full);
    pthread_mutex_unlock(&act->mb_mu);
  }
  if (g_inflight == 0) pthread_cond_broadcast(&g_sched_cv);
  pthread_mutex_unlock(&g_sched_mu);
}

static void unlock_gate_bit(int target_idx, int gate_bit) {
  if (target_idx < 0 || target_idx >= NODE_COUNT || gate_bit < 0 || gate_bit >= 32) return;
  pthread_mutex_lock(&g_sched_mu);
  NodeGroup* ng = &g_nodes[target_idx];
  if (!ng->cancelled && !g_shutdown) {
    bool was_gated = (ng->gate_mask != ng->spec->gate_all_mask);
    ng->gate_mask |= (1u << (uint32_t)gate_bit);
    bool now_ungated = (ng->gate_mask == ng->spec->gate_all_mask);
    if (was_gated && now_ungated && !ng->dormant) {
      for (int r = 0; r < ng->replica_count; r++) {
        ActorInstance* act = &ng->replicas[r];
        pthread_mutex_lock(&act->mb_mu);
        if (!act->booted) g_inflight++; /* account for initial boot */
        g_inflight += (int)act->len;     /* account for previously queued gated msgs */
        pthread_cond_broadcast(&act->mb_not_empty);
        pthread_mutex_unlock(&act->mb_mu);
      }
    }
  }
  pthread_mutex_unlock(&g_sched_mu);
}

static void enqueue_to_node(
  int target_idx,
  const char* ev_name,
  const VerinVal* raw_args,
  uint32_t argc,
  uint32_t wire_cap,
  FlowOverflow ov,
  bool wake_dormant,
  VerinCancelToken* sender_tok
) {
  if (target_idx < 0 || target_idx >= NODE_COUNT) return;
  FlowMsg msg;
  memset(&msg, 0, sizeof(msg));
  size_t el = strlen(ev_name);
  if (el >= sizeof(msg.event)) el = sizeof(msg.event) - 1;
  memcpy(msg.event, ev_name, el);
  msg.event[el] = '\\0';
  msg.argc = argc > 8u ? 8u : argc;
  for (uint32_t i = 0; i < msg.argc; i++) {
    msg.args[i] = verin_freeze_shared(NULL, raw_args[i]);
  }

  pthread_mutex_lock(&g_sched_mu);
  NodeGroup* ng = &g_nodes[target_idx];
  if (ng->cancelled || g_shutdown || g_halted) {
    pthread_mutex_unlock(&g_sched_mu);
    release_msg_args(&msg);
    return;
  }
  if (wake_dormant && ng->dormant) {
    ng->dormant = false;
    bool now_ungated = (ng->gate_mask == ng->spec->gate_all_mask);
    if (now_ungated) {
      for (int r = 0; r < ng->replica_count; r++) {
        ActorInstance* ra = &ng->replicas[r];
        pthread_mutex_lock(&ra->mb_mu);
        if (!ra->booted) g_inflight++;
        pthread_cond_broadcast(&ra->mb_not_empty);
        pthread_mutex_unlock(&ra->mb_mu);
      }
    }
  }
  bool is_active = !ng->dormant && (ng->gate_mask == ng->spec->gate_all_mask);
  int r_idx = (int)(ng->rr_cursor++ % (uint32_t)ng->replica_count);
  ActorInstance* act = &ng->replicas[r_idx];
  if (is_active) g_inflight++;
  pthread_mutex_unlock(&g_sched_mu);

  uint32_t eff_cap = (wire_cap > 0 && wire_cap < act->cap) ? wire_cap : act->cap;
  bool enqueued = false;
  bool replaced = false;

  pthread_mutex_lock(&act->mb_mu);
  if (act->exit_flag) {
    pthread_mutex_unlock(&act->mb_mu);
    release_msg_args(&msg);
    if (is_active) {
      pthread_mutex_lock(&g_sched_mu);
      if (g_inflight > 0) g_inflight--;
      if (g_inflight == 0) pthread_cond_broadcast(&g_sched_cv);
      pthread_mutex_unlock(&g_sched_mu);
    }
    return;
  }
  if (act->len >= eff_cap) {
    if (ov == OV_DROP_NEWEST) {
      __atomic_fetch_add(&g_dropped_packets, 1u, __ATOMIC_RELAXED);
      pthread_mutex_unlock(&act->mb_mu);
      release_msg_args(&msg);
      if (is_active) {
        pthread_mutex_lock(&g_sched_mu);
        if (g_inflight > 0) g_inflight--;
        if (g_inflight == 0) pthread_cond_broadcast(&g_sched_cv);
        pthread_mutex_unlock(&g_sched_mu);
      }
      return;
    } else if (ov == OV_DROP_OLDEST) {
      FlowMsg old = act->ring[act->head];
      act->head = (act->head + 1u) % act->cap;
      act->len--;
      release_msg_args(&old);
      __atomic_fetch_add(&g_dropped_packets, 1u, __ATOMIC_RELAXED);
      replaced = true;
    } else {
      /* OV_BLOCK: wait until space opens or cancelled/shutdown */
      while (act->len >= eff_cap && !act->exit_flag && verin_cancel_reason(sender_tok) == VERIN_CANCEL_NONE) {
        struct timespec ts;
        clock_gettime(CLOCK_REALTIME, &ts);
        ts.tv_nsec += 20000000L;
        if (ts.tv_nsec >= 1000000000L) { ts.tv_sec++; ts.tv_nsec -= 1000000000L; }
        pthread_cond_timedwait(&act->mb_not_full, &act->mb_mu, &ts);
      }
      if (act->exit_flag || verin_cancel_reason(sender_tok) != VERIN_CANCEL_NONE) {
        pthread_mutex_unlock(&act->mb_mu);
        release_msg_args(&msg);
        if (is_active) {
          pthread_mutex_lock(&g_sched_mu);
          if (g_inflight > 0) g_inflight--;
          if (g_inflight == 0) pthread_cond_broadcast(&g_sched_cv);
          pthread_mutex_unlock(&g_sched_mu);
        }
        return;
      }
    }
  }
  uint32_t tail = (act->head + act->len) % act->cap;
  act->ring[tail] = msg;
  act->len++;
  enqueued = true;
  pthread_cond_signal(&act->mb_not_empty);
  pthread_mutex_unlock(&act->mb_mu);

  if (is_active && (!enqueued || replaced)) {
    pthread_mutex_lock(&g_sched_mu);
    if (g_inflight > 0) g_inflight--;
    if (g_inflight == 0) pthread_cond_broadcast(&g_sched_cv);
    pthread_mutex_unlock(&g_sched_mu);
  }
}

static void route_emits(ActorInstance* src_act, VerinRtHeader* h) {
  if (!h || h->emits.len == 0) return;
  int from_idx = src_act->node_idx;

  /* Pass 1 (HIGHEST PRIORITY): cancels */
  for (uint32_t ei = 0; ei < h->emits.len; ei++) {
    const VerinEmit* em = &h->emits.items[ei];
    for (int wi = 0; wi < WIRE_COUNT; wi++) {
      const WireSpec* w = &WIRE_SPECS[wi];
      if (w->verb != VERB_CANCELS || w->from_node != from_idx) continue;
      if (strcmp(w->from_port, "*") == 0 ||
          (strlen(w->from_port) == em->port_len && memcmp(w->from_port, em->port, em->port_len) == 0)) {
        cancel_node_group(w->to_node);
      }
    }
  }

  /* Pass 2: gates */
  for (uint32_t ei = 0; ei < h->emits.len; ei++) {
    const VerinEmit* em = &h->emits.items[ei];
    for (int wi = 0; wi < WIRE_COUNT; wi++) {
      const WireSpec* w = &WIRE_SPECS[wi];
      if (w->verb != VERB_GATES || w->from_node != from_idx) continue;
      if (strcmp(w->from_port, "*") == 0 ||
          (strlen(w->from_port) == em->port_len && memcmp(w->from_port, em->port, em->port_len) == 0)) {
        unlock_gate_bit(w->to_node, w->gate_bit);
      }
    }
  }

  /* Pass 3: triggers, compensates, feeds, informs, exchanges */
  for (uint32_t ei = 0; ei < h->emits.len; ei++) {
    const VerinEmit* em = &h->emits.items[ei];
    for (int wi = 0; wi < WIRE_COUNT; wi++) {
      const WireSpec* w = &WIRE_SPECS[wi];
      if (w->from_node != from_idx) continue;
      if (w->verb == VERB_CANCELS || w->verb == VERB_GATES || w->verb == VERB_SUPERVISES) continue;
      if (strcmp(w->from_port, "*") == 0 ||
          (strlen(w->from_port) == em->port_len && memcmp(w->from_port, em->port, em->port_len) == 0)) {
        bool wake_dormant = (w->verb == VERB_TRIGGERS || w->verb == VERB_COMPENSATES);
        enqueue_to_node(w->to_node, w->to_port, em->args, em->argc, w->cap, w->overflow, wake_dormant, &src_act->cancel_tok);
      }
    }
  }
}

static bool actor_boot_machine(ActorInstance* act) {
  const NodeSpec* ns = &NODE_SPECS[act->node_idx];
  const MachineVtable* vt = MACHINES[ns->machine_idx];
  if (act->m) {
    vt->free_fn(act->m);
    act->m = NULL;
  }
  act->m = vt->new_fn(g_fuel_limit, g_fast_mode);
  VerinRtHeader* h = (VerinRtHeader*)act->m;
  verin_rt_set_cancel(h, &act->cancel_tok);
  if (ns->cap_att) verin_rt_set_cap_attenuation(h, ns->cap_att);
  if (ns->inputs_json && ns->inputs_json[0] && strcmp(ns->inputs_json, "{}") != 0) {
    vt->set_inputs_fn(act->m, (const uint8_t*)ns->inputs_json, strlen(ns->inputs_json));
  }
  jmp_buf jb;
  verin_rt_set_trap_jmp(h, &jb);
  if (setjmp(jb) != 0) {
    verin_rt_set_trap_jmp(h, NULL);
    return false;
  }
  vt->start_fn(act->m);
  verin_rt_set_trap_jmp(h, NULL);
  route_emits(act, h);
  pthread_mutex_lock(&g_sched_mu);
  act->booted = true;
  snapshot_actor_locked(act, act->m);
  pthread_mutex_unlock(&g_sched_mu);
  return true;
}

static void enqueue_restart_control(int target_idx) {
  if (target_idx < 0 || target_idx >= NODE_COUNT) return;
  NodeGroup* ng = &g_nodes[target_idx];
  for (int r = 0; r < ng->replica_count; r++) {
    ActorInstance* ra = &ng->replicas[r];
    FlowMsg ctrl;
    memset(&ctrl, 0, sizeof(ctrl));
    ctrl.is_restart = 1;
    pthread_mutex_lock(&ra->mb_mu);
    if (!ra->exit_flag && ra->len < ra->cap) {
      uint32_t tail = (ra->head + ra->len) % ra->cap;
      ra->ring[tail] = ctrl;
      ra->len++;
      g_inflight++;
      pthread_cond_signal(&ra->mb_not_empty);
    }
    pthread_mutex_unlock(&ra->mb_mu);
  }
}

static bool handle_actor_crash(ActorInstance* act) {
  const NodeSpec* ns = &NODE_SPECS[act->node_idx];
  const MachineVtable* vt = MACHINES[ns->machine_idx];
  if (act->m) {
    vt->free_fn(act->m);
    act->m = NULL;
  }
  int64_t now_ns = verin_posix_monotonic_ns();

  pthread_mutex_lock(&g_sched_mu);
  NodeGroup* ng = &g_nodes[act->node_idx];
  bool should_restart_self = false;

  if (SUP_ENABLED) {
    int64_t cutoff = now_ns - (int64_t)SUP_WINDOW_MS * 1000000LL;
    int keep = 0;
    for (int i = 0; i < g_restart_ts_len; i++) {
      if (g_restart_ts[i] >= cutoff) g_restart_ts[keep++] = g_restart_ts[i];
    }
    g_restart_ts_len = keep;

    if (g_restart_ts_len < SUP_MAX_RESTARTS) {
      if (g_restart_ts_len < 256) g_restart_ts[g_restart_ts_len++] = now_ns;
      act->restarts++;
      ng->restarts++;
      should_restart_self = true;
      if (SUP_STRATEGY == SUP_ONE_FOR_ALL) {
        for (int i = 0; i < NODE_COUNT; i++) {
          if (i != act->node_idx && !g_nodes[i].cancelled && !g_nodes[i].dormant) {
            g_nodes[i].restarts++;
            enqueue_restart_control(i);
          }
        }
      } else if (SUP_STRATEGY == SUP_REST_FOR_ONE) {
        for (int i = act->node_idx + 1; i < NODE_COUNT; i++) {
          if (!g_nodes[i].cancelled && !g_nodes[i].dormant) {
            g_nodes[i].restarts++;
            enqueue_restart_control(i);
          }
        }
      }
    } else {
      if (SUP_ESCALATE == ESC_HALT) {
        g_halted = true;
        g_shutdown = true;
        cancel_all_actors_locked();
        pthread_cond_broadcast(&g_sched_cv);
      } else if (SUP_ESCALATE == ESC_DRAIN) {
        g_draining = true;
        ng->cancelled = true;
        act->cancelled = true;
      } else {
        ng->cancelled = true;
        act->cancelled = true;
      }
    }
  } else if (ns->wire_max_restarts > 0 && act->restarts < ns->wire_max_restarts) {
    act->restarts++;
    ng->restarts++;
    should_restart_self = true;
  } else {
    g_halted = true;
    g_shutdown = true;
    cancel_all_actors_locked();
    pthread_cond_broadcast(&g_sched_cv);
  }
  pthread_mutex_unlock(&g_sched_mu);

  if (should_restart_self) {
    return actor_boot_machine(act);
  }
  return false;
}

static void* actor_thread_main(void* arg) {
  ActorInstance* act = (ActorInstance*)arg;
  const NodeSpec* ns = &NODE_SPECS[act->node_idx];
  const MachineVtable* vt = MACHINES[ns->machine_idx];

  /* Wait until node is neither dormant nor gated (or exits) */
  for (;;) {
    pthread_mutex_lock(&g_sched_mu);
    NodeGroup* ng = &g_nodes[act->node_idx];
    bool stop = act->cancelled || g_shutdown || g_halted;
    bool ready = !ng->dormant && (ng->gate_mask == ns->gate_all_mask);
    pthread_mutex_unlock(&g_sched_mu);

    if (stop) break;
    if (ready) {
      if (!act->booted) {
        bool ok = actor_boot_machine(act);
        if (!ok) (void)handle_actor_crash(act);
        pthread_mutex_lock(&g_sched_mu);
        if (g_inflight > 0) g_inflight--;
        if (g_inflight == 0) pthread_cond_broadcast(&g_sched_cv);
        pthread_mutex_unlock(&g_sched_mu);
      }
      break;
    }
    pthread_mutex_lock(&act->mb_mu);
    if (!act->exit_flag) {
      struct timespec ts;
      clock_gettime(CLOCK_REALTIME, &ts);
      ts.tv_nsec += 15000000L;
      if (ts.tv_nsec >= 1000000000L) { ts.tv_sec++; ts.tv_nsec -= 1000000000L; }
      pthread_cond_timedwait(&act->mb_not_empty, &act->mb_mu, &ts);
    }
    pthread_mutex_unlock(&act->mb_mu);
  }

  /* Main actor message / tick loop */
  for (;;) {
    FlowMsg msg;
    bool has_msg = false;

    pthread_mutex_lock(&act->mb_mu);
    while (act->len == 0 && !act->exit_flag) {
      if (g_run_ticks && vt->tick_event_id >= 0 && act->m && !act->done) break;
      pthread_cond_wait(&act->mb_not_empty, &act->mb_mu);
    }
    if (act->exit_flag) {
      pthread_mutex_unlock(&act->mb_mu);
      break;
    }
    if (act->len > 0) {
      msg = act->ring[act->head];
      act->head = (act->head + 1u) % act->cap;
      act->len--;
      has_msg = true;
      pthread_cond_signal(&act->mb_not_full);
    }
    pthread_mutex_unlock(&act->mb_mu);

    if (has_msg) {
      if (msg.is_restart) {
        (void)actor_boot_machine(act);
      } else if (act->m && !act->done) {
        int32_t ev_id = find_event_id(vt, msg.event);
        if (ev_id >= 0) {
          VerinRtHeader* h = (VerinRtHeader*)act->m;
          jmp_buf jb;
          verin_rt_set_trap_jmp(h, &jb);
          if (setjmp(jb) != 0) {
            verin_rt_set_trap_jmp(h, NULL);
            (void)handle_actor_crash(act);
          } else {
            int32_t handled = vt->step_fn(act->m, ev_id, msg.argc > 0 ? msg.args : NULL, (int32_t)msg.argc);
            verin_rt_set_trap_jmp(h, NULL);
            if (handled) {
              route_emits(act, h);
            }
            pthread_mutex_lock(&g_sched_mu);
            snapshot_actor_locked(act, act->m);
            pthread_mutex_unlock(&g_sched_mu);
          }
        }
      }
      release_msg_args(&msg);
      pthread_mutex_lock(&g_sched_mu);
      if (g_inflight > 0) g_inflight--;
      if (g_inflight == 0) pthread_cond_broadcast(&g_sched_cv);
      pthread_mutex_unlock(&g_sched_mu);
    } else if (g_run_ticks && vt->tick_event_id >= 0 && act->m && !act->done) {
      if (verin_cancel_reason(&act->cancel_tok) != VERIN_CANCEL_NONE) break;
      VerinRtHeader* h = (VerinRtHeader*)act->m;
      jmp_buf jb;
      verin_rt_set_trap_jmp(h, &jb);
      if (setjmp(jb) != 0) {
        verin_rt_set_trap_jmp(h, NULL);
        if (!handle_actor_crash(act)) break;
      } else {
        (void)vt->step_fn(act->m, vt->tick_event_id, NULL, 0);
        verin_rt_set_trap_jmp(h, NULL);
        route_emits(act, h);
        pthread_mutex_lock(&g_sched_mu);
        snapshot_actor_locked(act, act->m);
        pthread_mutex_unlock(&g_sched_mu);
      }
    }
  }

  /* Clean exit: run exit {} block on cancellation if machine is still alive */
  if (act->m) {
    pthread_mutex_lock(&g_sched_mu);
    bool was_cancelled = act->cancelled;
    pthread_mutex_unlock(&g_sched_mu);
    if (was_cancelled) {
      vt->cancel_fn(act->m);
    }
    pthread_mutex_lock(&g_sched_mu);
    snapshot_actor_locked(act, act->m);
    pthread_mutex_unlock(&g_sched_mu);
    vt->free_fn(act->m);
    act->m = NULL;
  }
  return NULL;
}

static VerinVal parse_cli_scalar(const char* raw) {
  if (strcmp(raw, "true") == 0) return VERIN_TRUE;
  if (strcmp(raw, "false") == 0) return VERIN_FALSE;
  if (strcmp(raw, "null") == 0) return VERIN_NULL;
  char* end = NULL;
  double d = strtod(raw, &end);
  if (end != raw && *end == '\\0') return verin_box_f64(d);
  /* Heap-owned string (rc=1) so release_msg_args frees it cleanly */
  size_t len = strlen(raw);
  VerinStr* hs = (VerinStr*)malloc(sizeof(VerinStr) + len + 1u);
  if (!hs) abort();
  char* data = (char*)(hs + 1);
  if (len > 0) memcpy(data, raw, len);
  data[len] = '\\0';
  hs->rc = 1;
  hs->len = (uint32_t)len;
  hs->flags = VERIN_STR_ASCII;
  hs->hash = 0;
  hs->ptr = data;
  return verin_tag_ptr(VERIN_TAG_STR, hs);
}

static bool wait_quiescent(int64_t deadline_ns) {
  pthread_mutex_lock(&g_sched_mu);
  while (g_inflight > 0 && !g_halted && !g_shutdown && !g_sig_stop) {
    if (deadline_ns > 0 && verin_posix_monotonic_ns() >= deadline_ns) {
      pthread_mutex_unlock(&g_sched_mu);
      return false;
    }
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    ts.tv_nsec += 20000000L;
    if (ts.tv_nsec >= 1000000000L) { ts.tv_sec++; ts.tv_nsec -= 1000000000L; }
    pthread_cond_timedwait(&g_sched_cv, &g_sched_mu, &ts);
  }
  pthread_mutex_unlock(&g_sched_mu);
  return true;
}

static int resolve_auto_workers(int cli_workers) {
  if (cli_workers > 0) return cli_workers;
  const char* ev = getenv("VERIN_WORKERS");
  if (ev && *ev) {
    int n = atoi(ev);
    if (n > 0) return n;
  }
  long ncpu = sysconf(_SC_NPROCESSORS_ONLN);
  return ncpu > 0 ? (int)ncpu : 1;
}

static void print_summary_json(void) {
  printf("{\\"flowName\\":\\"%s\\",\\"halted\\":%s,\\"draining\\":%s,\\"droppedPackets\\":%llu,\\"nodes\\":{",
         FLOW_NAME,
         g_halted ? "true" : "false",
         g_draining ? "true" : "false",
         (unsigned long long)__atomic_load_n(&g_dropped_packets, __ATOMIC_RELAXED));
  for (int i = 0; i < NODE_COUNT; i++) {
    NodeGroup* ng = &g_nodes[i];
    const NodeSpec* ns = ng->spec;
    const MachineVtable* vt = MACHINES[ns->machine_idx];
    ActorInstance* rep0 = &ng->replicas[0];
    if (i > 0) putchar(',');
    const char* st_name = rep0->booted ? find_state_name(vt, rep0->last_state_id) : NULL;
    printf("\\"%s\\":{\\"state\\":", ns->name);
    if (st_name) printf("\\"%s\\"", st_name);
    else printf("null");
    printf(",\\"done\\":%s,\\"cancelled\\":%s,\\"dormant\\":%s,\\"gated\\":%s,\\"restarts\\":%d,\\"replicas\\":%d,\\"output\\":%s}",
           rep0->done ? "true" : "false",
           ng->cancelled ? "true" : "false",
           ng->dormant ? "true" : "false",
           (ng->gate_mask != ns->gate_all_mask) ? "true" : "false",
           ng->restarts,
           ng->replica_count,
           rep0->last_output_json[0] ? rep0->last_output_json : "null");
  }
  printf("}}\\n");
  fflush(stdout);
}

int main(int argc, char** argv) {
  verin_posix_set_args(argc, argv);
  signal(SIGPIPE, SIG_IGN);
  signal(SIGINT, on_signal_stop);
  signal(SIGTERM, on_signal_stop);

  int cli_workers = 0;
  int64_t timeout_ms = 0;
  bool print_json = false;
  bool has_send = false;
  bool daemon_mode = false;

  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "--workers") == 0 && i + 1 < argc) {
      cli_workers = atoi(argv[++i]);
    } else if (strcmp(argv[i], "--timeout-ms") == 0 && i + 1 < argc) {
      timeout_ms = atoll(argv[++i]);
    } else if (strcmp(argv[i], "--fuel-limit") == 0 && i + 1 < argc) {
      g_fuel_limit = atoi(argv[++i]);
    } else if (strcmp(argv[i], "--mode") == 0 && i + 1 < argc) {
      const char* m_arg = argv[++i];
      g_fast_mode = (strcmp(m_arg, "fast") == 0 || strcmp(m_arg, "raw") == 0) ? 1 : 0;
    } else if (strcmp(argv[i], "--json") == 0) {
      print_json = true;
    } else if (strcmp(argv[i], "--daemon") == 0) {
      daemon_mode = true;
    } else if (strcmp(argv[i], "--send") == 0 && i + 1 < argc) {
      has_send = true;
      i++;
    } else if (strcmp(argv[i], "--sleep-ms") == 0 && i + 1 < argc) {
      i++;
    }
  }

  bool any_tick = false;
  for (int i = 0; i < NODE_COUNT; i++) {
    if (MACHINES[NODE_SPECS[i].machine_idx]->tick_event_id >= 0) any_tick = true;
  }
  g_run_ticks = daemon_mode || (!has_send && any_tick);
  if (has_send) print_json = true;

  int auto_workers = resolve_auto_workers(cli_workers);
  int64_t deadline_ns = (timeout_ms > 0) ? (verin_posix_monotonic_ns() + timeout_ms * 1000000LL) : 0;

  /* Initialize all node groups and actor instances */
  for (int i = 0; i < NODE_COUNT; i++) {
    const NodeSpec* ns = &NODE_SPECS[i];
    NodeGroup* ng = &g_nodes[i];
    ng->spec = ns;
    ng->replica_count = (ns->replicas_spec > 0) ? ns->replicas_spec : auto_workers;
    if (ng->replica_count < 1) ng->replica_count = 1;
    ng->rr_cursor = 0;
    ng->gate_mask = 0;
    ng->dormant = ns->dormant_init != 0;
    ng->cancelled = false;
    ng->restarts = 0;
    ng->replicas = (ActorInstance*)calloc((size_t)ng->replica_count, sizeof(ActorInstance));
    if (!ng->replicas) abort();

    bool boot_now = !ng->dormant && (ng->gate_mask == ns->gate_all_mask);
    for (int r = 0; r < ng->replica_count; r++) {
      ActorInstance* act = &ng->replicas[r];
      act->node_idx = i;
      act->replica_idx = r;
      act->cap = ns->mailbox_cap > 16u ? ns->mailbox_cap : 16u;
      act->ring = (FlowMsg*)calloc(act->cap, sizeof(FlowMsg));
      if (!act->ring) abort();
      pthread_mutex_init(&act->mb_mu, NULL);
      pthread_cond_init(&act->mb_not_empty, NULL);
      pthread_cond_init(&act->mb_not_full, NULL);
      verin_cancel_init(&act->cancel_tok, timeout_ms);
      strcpy(act->last_output_json, "null");
      if (boot_now) g_inflight++;
    }
  }

  /* Spawn one OS thread per actor instance / replica */
  for (int i = 0; i < NODE_COUNT; i++) {
    NodeGroup* ng = &g_nodes[i];
    for (int r = 0; r < ng->replica_count; r++) {
      ActorInstance* act = &ng->replicas[r];
      if (pthread_create(&act->tid, NULL, actor_thread_main, act) == 0) {
        act->thread_started = true;
      }
    }
  }

  /* Wait for initial boot wave to settle before dispatching CLI --send commands */
  bool timed_out = false;
  if (!g_run_ticks) {
    if (!wait_quiescent(deadline_ns)) timed_out = true;
  }

  /* Dispatch CLI --send, --wait, and --sleep-ms in order */
  int cli_exit = 0;
  for (int i = 1; i < argc && !timed_out && !g_halted && !g_sig_stop; i++) {
    if (strcmp(argv[i], "--wait") == 0 || strcmp(argv[i], "--drain") == 0) {
      if (!wait_quiescent(deadline_ns)) timed_out = true;
    } else if (strcmp(argv[i], "--sleep-ms") == 0 && i + 1 < argc) {
      int ms = atoi(argv[++i]);
      if (ms > 0) {
        struct timespec ts = { ms / 1000, (ms % 1000) * 1000000L };
        nanosleep(&ts, NULL);
      }
    } else if (strcmp(argv[i], "--send") == 0 && i + 1 < argc) {
      const char* spec = argv[++i];
      const char* c1 = strchr(spec, ':');
      if (!c1) {
        fprintf(stderr, "Invalid --send '%s' (expected node:event[:arg1,arg2])\\n", spec);
        cli_exit = 2;
        break;
      }
      char nname[128];
      size_t nl = (size_t)(c1 - spec);
      if (nl >= sizeof(nname)) nl = sizeof(nname) - 1;
      memcpy(nname, spec, nl);
      nname[nl] = '\\0';
      int nidx = find_node_idx(nname);
      if (nidx < 0) {
        fprintf(stderr, "Unknown flow node '%s'\\n", nname);
        cli_exit = 2;
        break;
      }
      const char* ev_start = c1 + 1;
      const char* c2 = strchr(ev_start, ':');
      char ename[128];
      size_t el = c2 ? (size_t)(c2 - ev_start) : strlen(ev_start);
      if (el >= sizeof(ename)) el = sizeof(ename) - 1;
      memcpy(ename, ev_start, el);
      ename[el] = '\\0';
      VerinVal args[8];
      uint32_t nargs = 0;
      if (c2 && c2[1]) {
        const char* p = c2 + 1;
        while (*p && nargs < 8u) {
          const char* comma = strchr(p, ',');
          size_t al = comma ? (size_t)(comma - p) : strlen(p);
          char abuf[512];
          if (al >= sizeof(abuf)) al = sizeof(abuf) - 1;
          memcpy(abuf, p, al);
          abuf[al] = '\\0';
          args[nargs++] = parse_cli_scalar(abuf);
          if (!comma) break;
          p = comma + 1;
        }
      }
      enqueue_to_node(nidx, ename, args, nargs, 0u, OV_BLOCK, false, NULL);
      for (uint32_t k = 0; k < nargs; k++) verin_val_release(args[k]);
    }
  }

  /* Wait for quiescence (batch) or signal/timeout (daemon/tick server) */
  if (cli_exit == 0 && !timed_out) {
    if (g_run_ticks) {
      while (!g_sig_stop && !g_halted) {
        if (deadline_ns > 0 && verin_posix_monotonic_ns() >= deadline_ns) {
          timed_out = true;
          break;
        }
        struct timespec ts = { 0, 20000000L };
        nanosleep(&ts, NULL);
      }
    } else {
      if (!wait_quiescent(deadline_ns)) timed_out = true;
    }
  }

  /* Shutdown all actor threads cleanly */
  pthread_mutex_lock(&g_sched_mu);
  g_shutdown = true;
  cancel_all_actors_locked();
  pthread_cond_broadcast(&g_sched_cv);
  pthread_mutex_unlock(&g_sched_mu);

  for (int i = 0; i < NODE_COUNT; i++) {
    NodeGroup* ng = &g_nodes[i];
    for (int r = 0; r < ng->replica_count; r++) {
      ActorInstance* act = &ng->replicas[r];
      if (act->thread_started) pthread_join(act->tid, NULL);
    }
  }

  if (print_json && cli_exit == 0) {
    print_summary_json();
  }

  for (int i = 0; i < NODE_COUNT; i++) {
    NodeGroup* ng = &g_nodes[i];
    for (int r = 0; r < ng->replica_count; r++) {
      ActorInstance* act = &ng->replicas[r];
      verin_cancel_destroy(&act->cancel_tok);
      pthread_mutex_destroy(&act->mb_mu);
      pthread_cond_destroy(&act->mb_not_empty);
      pthread_cond_destroy(&act->mb_not_full);
      free(act->ring);
    }
    free(ng->replicas);
  }

  if (cli_exit != 0) return cli_exit;
  if (timed_out) return 124;
  if (g_halted) return 1;
  return 0;
}
`;
}

/**
 * Compiles a Verin multi-machine `flow` into a standalone native C11 actor-thread
 * supervisor executable (one OS thread + private arena + `VerinCancelToken` + bounded
 * mailbox per node / replica).
 */
export function buildNativeFlowBinary(
  checked: CheckedProgram,
  options: NativeFlowBuildOptions,
): NativeFlowBuildResult {
  const program = checked.program;
  if (!program.flows || program.flows.length === 0) {
    throw new Error("buildNativeFlowBinary requires a program with at least one 'flow' declaration.");
  }
  const rawFlow = options.flowName
    ? program.flows.find((f) => f.name === options.flowName)
    : program.flows[0];
  if (!rawFlow) {
    throw new Error(`Flow '${options.flowName}' not found in program.`);
  }

  const tc = detectLlvmToolchain();
  if (!tc.available || !tc.clangPath) {
    throw new Error(`LLVM/clang toolchain not found on PATH.\nInstall it with:\n  ${tc.installHint}`);
  }
  const rtC = join(RUNTIME_DIR, "verin_rt.c");
  const posixC = join(RUNTIME_DIR, "verin_posix.c");
  if (!existsSync(rtC) || !existsSync(posixC)) {
    throw new Error(`Native runtime files not found in ${RUNTIME_DIR}`);
  }

  const preset = resolveBuildProfile(options.profile);
  const optLevel: NativeOptLevel = options.optLevel ?? preset.optLevel;
  const opt = `-${optLevel}`;
  const marchNative = options.marchNative !== false;
  const march = marchNative ? ["-march=native"] : [];
  const ltoMode: LtoMode =
    options.lto !== undefined
      ? resolveLtoMode(options.lto, optLevel)
      : options.optLevel !== undefined
        ? resolveLtoMode(undefined, optLevel)
        : preset.lto;
  const clangVersion = tc.clangVersion ?? "clang";

  const edgeDefs = new Map(program.edges.map((e) => [e.name, e.config]));
  const policyTable = buildPolicyTable(program);

  // Collect & check all distinct machines/protocols referenced in this flow
  const machineDeclByName = new Map<string, Program>();
  for (const m of program.machines) {
    machineDeclByName.set(m.name, m.program);
  }
  for (const p of program.protocols) {
    machineDeclByName.set(p.name, p.program);
  }

  const workDir = mkdtempSync(join(tmpdir(), "verin-flow-native-"));
  try {
    const machineIndexByName = new Map<string, number>();
    const compiledMachines: CompiledFlowMachine[] = [];
    const declaredPosixSet = new Set<string>();

    for (const n of rawFlow.nodes) {
      if (machineIndexByName.has(n.machine)) continue;
      const baseProg = machineDeclByName.get(n.machine);
      if (!baseProg) {
        throw new Error(`Flow node '${n.name}' references unknown machine '${n.machine}'`);
      }
      const subProg: Program = {
        ...baseProg,
        uses: Array.from(new Set([...program.uses, ...baseProg.uses])),
        policies: [...(program.policies ?? []), ...(baseProg.policies ?? [])],
        traits: [...(program.traits ?? []), ...(baseProg.traits ?? [])],
        contracts: [...(program.contracts ?? []), ...(baseProg.contracts ?? [])],
        machines: [...program.machines, ...baseProg.machines],
        fns: [...program.fns, ...baseProg.fns],
        frames: [...program.frames, ...baseProg.frames],
        grammars: [...program.grammars, ...baseProg.grammars],
      };
      const subChecked = check(subProg);
      const errs = subChecked.diagnostics.filter((d) => d.severity === "error");
      if (errs.length > 0) {
        throw new Error(`Machine '${n.machine}' check failed: ${errs.map((e) => e.message).join("; ")}`);
      }
      for (const cap of subChecked.manifest.capabilities ?? []) {
        if (Object.hasOwn(NATIVE_FLOW_POSIX_CAP_BITS, cap)) declaredPosixSet.add(cap);
      }
      const mIdx = compiledMachines.length;
      const prefix = normalizeSymbolPrefix(`verin_fm${mIdx}_`);
      const modOpts: EmitLlvmOptions = {
        mode: options.mode,
        fuelMetering: options.fuelMetering,
        targetTriple: options.targetTriple,
        target: options.target,
        symbolPrefix: prefix,
      };
      const ll = emitLlvm(subChecked, modOpts);
      const hdr = emitCHeader(subChecked, modOpts);
      const ir = buildIr(subChecked, { mode: options.mode, fuelMetering: options.fuelMetering });
      const headerFile = `fm_${mIdx}.h`;
      const llPath = join(workDir, `fm_${mIdx}.ll`);
      writeFileSync(join(workDir, headerFile), hdr, "utf8");
      writeFileSync(llPath, ll, "utf8");
      compiledMachines.push({
        name: n.machine,
        prefix,
        checked: subChecked,
        ir,
        headerFile,
        llPath,
        llBytes: Buffer.byteLength(ll, "utf8"),
      });
      machineIndexByName.set(n.machine, mIdx);
    }

    // Default-deny capability policy enforcement across all machines in the flow
    const allowSet = new Set(options.allowCapabilities ?? []);
    const declaredPosix = [...declaredPosixSet];
    const deniedPosix = declaredPosix.filter((c) => !allowSet.has(c));
    if (deniedPosix.length > 0) {
      throw new Error(
        `Capability policy denied: native flow '${rawFlow.name}' requires POSIX capability '${deniedPosix.join("', '")}', ` +
          `which is denied by default. Grant explicitly via allowCapabilities (or --allow-cap ${deniedPosix.join(",")}).`,
      );
    }

    // Resolve nodes & wires
    const nodeIdxByName = new Map<string, number>();
    rawFlow.nodes.forEach((n, idx) => nodeIdxByName.set(n.name, idx));

    const gateSourcesByNode = new Map<number, string[]>();
    const dormantNodes = new Set<number>();
    const wireMaxRestarts = new Map<number, number>();
    const mailboxCapByNode = new Map<number, number>();
    const resolvedWires: ResolvedFlowWire[] = [];

    for (const w of rawFlow.wires) {
      const fromIdx = nodeIdxByName.get(w.from.node);
      if (fromIdx === undefined) continue;
      const cfg = resolveFlowEdgeConfig(w, edgeDefs, policyTable);
      for (const t of w.targets) {
        const toIdx = nodeIdxByName.get(t.node);
        if (toIdx === undefined) continue;
        let gateBit = -1;
        if (w.verb === "gates") {
          const key = `${w.from.node}.${w.from.port ?? "*"}`;
          let list = gateSourcesByNode.get(toIdx);
          if (!list) {
            list = [];
            gateSourcesByNode.set(toIdx, list);
          }
          gateBit = list.indexOf(key);
          if (gateBit < 0) {
            gateBit = list.length;
            list.push(key);
          }
        } else if (w.verb === "triggers" || w.verb === "compensates") {
          dormantNodes.add(toIdx);
        } else if (w.verb === "supervises") {
          wireMaxRestarts.set(toIdx, cfg.max);
        }
        const prevCap = mailboxCapByNode.get(toIdx) ?? 16;
        if (cfg.cap > prevCap) mailboxCapByNode.set(toIdx, cfg.cap);
        resolvedWires.push({
          fromNodeIdx: fromIdx,
          fromPort: w.from.port ?? "*",
          toNodeIdx: toIdx,
          toPort: t.port ?? w.from.port ?? "msg",
          verb: w.verb,
          cap: cfg.cap,
          overflow: cfg.overflow,
          gateBit,
        });
      }
    }

    const resolvedNodes: ResolvedFlowNode[] = rawFlow.nodes.map((n, idx) => {
      let nodeAtt = n.capAttenuation;
      if (!nodeAtt) {
        const capEntries = n.withCaps ? [...n.withCaps] : [];
        if (n.withPolicy) {
          const resolvedEntries = policyTable.resolveRef(n.withPolicy);
          for (const ent of resolvedEntries) {
            if (ent.kind === "caps") {
              for (const [k, v] of Object.entries(ent.args)) {
                if (v.value.kind === "call") capEntries.push({ key: k, value: v.value });
              }
            }
          }
        }
        if (capEntries.length > 0) {
          const diags: Diagnostic[] = [];
          nodeAtt = lowerNodeCapAttenuation(capEntries, diags, rawFlow.name, n.name);
          const errs = diags.filter((d) => d.severity === "error");
          if (errs.length > 0) {
            throw new Error(`Invalid 'under caps(...)' on node '${n.name}': ${errs.map((e) => e.message).join("; ")}`);
          }
        }
      }
      const inputsObj: Record<string, unknown> = {};
      for (const na of n.namedArgs) {
        const val = evalConstExpr(na.value);
        if (val !== undefined) inputsObj[na.name] = val;
      }
      return {
        index: idx,
        name: n.name,
        machineIdx: machineIndexByName.get(n.machine)!,
        replicasSpec: n.replicas === "auto" ? 0 : Math.max(1, n.replicas),
        dormantInit: dormantNodes.has(idx),
        gateSources: gateSourcesByNode.get(idx) ?? [],
        wireMaxRestarts: wireMaxRestarts.get(idx) ?? 0,
        inputsJson: JSON.stringify(inputsObj),
        capAttenuation: nodeAtt,
        mailboxCap: mailboxCapByNode.get(idx) ?? 64,
      };
    });

    const driverC = emitFlowSupervisorC({
      flow: rawFlow,
      machines: compiledMachines,
      nodes: resolvedNodes,
      wires: resolvedWires,
      fastMode: options.mode === "fast" || options.mode === "raw",
    });
    const driverPath = join(workDir, "flow_supervisor.c");
    writeFileSync(driverPath, driverC, "utf8");

    const posixFlags: string[] = [];
    let posixMask = 0;
    for (const cap of declaredPosix) {
      const spec = NATIVE_FLOW_POSIX_CAP_BITS[cap]!;
      posixFlags.push(`-D${spec.macro}=1`);
      posixMask |= spec.bit;
    }
    posixFlags.push(`-DVERIN_POSIX_CAP_MASK=${posixMask}u`);

    const extraCFlags = options.extraCFlags ?? [];
    const extraLinkerFlags = options.extraLinkerFlags ?? [];
    const hasSanitizer = extraCFlags.some((f) => f.startsWith("-fsanitize=")) || extraLinkerFlags.some((f) => f.startsWith("-fsanitize="));
    const effectiveLto: LtoMode = hasSanitizer ? "off" : ltoMode;
    const ltoLinkFlags = effectiveLto === "full" ? ["-flto=full"] : effectiveLto === "thin" ? ["-flto=thin"] : [];

    // Compile runtime, posix layer, optional worker pool, and supervisor C driver cleanly
    const rtObj = join(workDir, "verin_rt.o");
    const posixObj = join(workDir, "verin_posix.o");
    const supObj = join(workDir, "flow_supervisor.o");
    const cLtoFlag = effectiveLto === "thin" ? ["-flto=thin"] : effectiveLto === "full" ? ["-flto=full"] : [];
    const needsPool = compiledMachines.some((m) => readFileSync(m.llPath, "utf8").includes("@verin_pool_"));
    const poolObjs: string[] = [];
    if (needsPool) {
      const poolC = join(RUNTIME_DIR, "verin_pool.c");
      const poolObj = join(workDir, "verin_pool.o");
      execFileSync(
        tc.clangPath,
        ["-std=c11", opt, ...march, ...cLtoFlag, ...extraCFlags, "-c", `-I${RUNTIME_DIR}`, poolC, "-o", poolObj],
        { stdio: "pipe" },
      );
      poolObjs.push(poolObj);
    }

    execFileSync(
      tc.clangPath,
      ["-std=c11", opt, ...march, ...cLtoFlag, ...extraCFlags, "-c", `-I${RUNTIME_DIR}`, rtC, "-o", rtObj],
      { stdio: "pipe" },
    );
    execFileSync(
      tc.clangPath,
      ["-std=c11", opt, ...march, ...cLtoFlag, ...posixFlags, ...extraCFlags, "-c", `-I${RUNTIME_DIR}`, posixC, "-o", posixObj],
      { stdio: "pipe" },
    );
    execFileSync(
      tc.clangPath,
      [
        "-std=c11",
        opt,
        ...march,
        ...cLtoFlag,
        "-Wall",
        "-Wextra",
        "-Werror",
        ...extraCFlags,
        "-c",
        `-I${RUNTIME_DIR}`,
        `-I${workDir}`,
        driverPath,
        "-o",
        supObj,
      ],
      { stdio: "pipe" },
    );

    const linkArgs: string[] = [
      opt,
      ...march,
      ...ltoLinkFlags,
      ...(tc.hasLld && !hasSanitizer ? ["-fuse-ld=lld"] : []),
      "-Wno-override-module",
      ...extraCFlags,
      ...compiledMachines.map((m) => m.llPath),
      rtObj,
      posixObj,
      ...poolObjs,
      supObj,
      "-lpthread",
      "-lm",
      ...extraLinkerFlags,
      "-o",
      options.outPath,
    ];
    execFileSync(tc.clangPath, linkArgs, { stdio: "pipe" });

    return {
      outPath: options.outPath,
      llBytes: compiledMachines.reduce((acc, m) => acc + m.llBytes, 0),
      clangVersion,
      lto: effectiveLto,
      optLevel,
      hideRuntimeSymbols: false,
      runtimeCacheHit: false,
      flowName: rawFlow.name,
      machines: compiledMachines.map((m) => ({ name: m.name, prefix: m.prefix, llBytes: m.llBytes })),
      nodes: resolvedNodes.map((n) => n.name),
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

// Re-export unused helper reference check guard
void isOptBetEnabled;
void getDefaultRuntimeCacheDir;
