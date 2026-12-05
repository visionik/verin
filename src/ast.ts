import type { FrameFieldSpec, GrammarDialect } from "./codec.ts";

export interface Span {
  line: number;
  col: number;
  endLine?: number;
  endCol?: number;
  offset?: number;
  endOffset?: number;
}

export type SemanticEdgeVerb =
  | "feeds"
  | "informs"
  | "triggers"
  | "gates"
  | "cancels"
  | "supervises"
  | "compensates"
  | "exchanges";

export interface ImportDecl {
  specifier: string;
  alias?: string;
  span: Span;
}

export interface GenericParam {
  name: string;
  /** Set for compile-time const size/integer parameters, e.g. `rows: int`. */
  constType?: string;
  span: Span;
}

export interface FnDecl {
  doc?: string;
  name: string;
  typeParams?: GenericParam[];
  params: Param[];
  returnType?: string;
  body: Stmt[];
  /** Explicitly declared `pure fn`: compiler enforces zero capabilities, zero durable writes, zero host fns. */
  isPure?: boolean;
  /** True when `pure` was explicitly written on this declaration (used to check omitted-sig impl bodies). */
  explicitPure?: boolean;
  /** True for `kernel fn` / `kernel(tile: WxH) fn` portable verified GPU kernels (#26). */
  isKernel?: boolean;
  /** Workgroup tile dimensions [x, y, z] for `kernel(tile: ...)` (default [64, 1, 1]). */
  tileSize?: [number, number, number];
  /** True for body-less public signatures fulfilled inside a unit's `impl { ... }` block. */
  isBodyless?: boolean;
  /** True for TP7 omitted-signature impl bodies (`fn Store.get.cost { ... }`) inheriting signature from `interface { ... }`. */
  omittedSig?: boolean;
  /** Declaring unit identity for `readonly` / `private` field visibility checks. */
  unitOwner?: string;
  /** True when `export fn` (or stateless `unit` `interface` `fn`) is directly exported to WASM/C/host bindings (#46). */
  isExported?: boolean;
  /** Set to `"C"` for `export "C" fn` native C-ABI callbacks / entrypoints (#49). */
  exportAbi?: "C";
  /** True when declared inside a `unit` `interface { ... }` block. */
  isUnitInterface?: boolean;
  /** Struct name when lowered from a struct method. */
  methodOf?: string;
  span: Span;
}

export type ExternLinkSpec =
  | { kind: "lib"; name: string }
  | { kind: "framework"; name: string }
  | { kind: "static"; name: string };

export interface ExternFnDecl {
  doc?: string;
  name: string;
  /** Native C symbol name (defaults to `name`, overridden by `as "sym"`). */
  symbol: string;
  abi: "C";
  link?: ExternLinkSpec;
  params: Param[];
  returnType?: string;
  variadic?: boolean;
  span: Span;
}

export type ConditionalDeclBlock =
  | {
      kind: "if";
      cond: Expr;
      thenProg: Program;
      elseProg?: Program;
      span: Span;
    }
  | {
      kind: "match";
      subject: Expr;
      arms: Array<{ pattern: MatchPattern; prog: Program; span: Span }>;
      span: Span;
    };

export interface HostFnDecl {
  doc?: string;
  name: string;
  params: Param[];
  returnType?: string;
  /** Optional postconditions checked at the FFI return boundary & modeled as assume-guarantee contracts by BFS/TLA+/Lean 4/Z3. */
  ensures: Expr[];
  span: Span;
}

export interface MigrateDecl {
  fromVersion: string;
  body: Stmt[];
  span: Span;
}

export type PolicyKind = "budget" | "retry" | "caps" | "pipe" | "flags" | "seed" | "grammar" | "bundle";

export interface PolicyArg {
  key: string;
  value: Expr;
  raw?: string;
}

export interface PolicyRef {
  name: string;
  args: PolicyArg[];
  span: Span;
}

export interface PolicyDecl {
  doc?: string;
  name: string;
  items: PolicyRef[];
  span: Span;
}

export interface ViewDecl {
  doc?: string;
  name: string;
  params: Param[];
  typeName?: string;
  body: Stmt[];
  span: Span;
}

export interface TraitDecl {
  doc?: string;
  name: string;
  program: Program;
  span: Span;
}

export interface ContractDecl {
  doc?: string;
  name: string;
  accepts: EventSig[];
  emits: EventSig[];
  views: Array<{ name: string; typeName?: string; span: Span }>;
  invariants: Expr[];
  span: Span;
}

export interface ChildRunDecl {
  machine: string;
  args: Expr[];
  namedArgs: Array<{ name: string; value: Expr }>;
  handlers: OnHandler[];
  span: Span;
}

export interface ParallelBranchDecl {
  name: string;
  machine?: string;
  args: Expr[];
  namedArgs: Array<{ name: string; value: Expr }>;
  inlineProgram?: Program;
  span: Span;
}

export interface ConcurrentRegionDecl {
  mode: "parallel" | "race";
  branches: ParallelBranchDecl[];
  handlers: OnHandler[];
  timers: TimerHandler[];
  span: Span;
}

export interface FlowParamDecl {
  name: string;
  contractName?: string;
  defaultMachine?: string;
  defaultArgs: Expr[];
  defaultNamedArgs: Array<{ name: string; value: Expr }>;
  span: Span;
}

export interface EnumVariantField {
  name: string;
  typeName: string;
  span?: Span;
}

export interface EnumVariantDecl {
  name: string;
  value: number;
  fields?: EnumVariantField[];
  span?: Span;
}

export interface EnumDecl {
  doc?: string;
  name: string;
  typeParams?: GenericParam[];
  backingType?: string;
  variants: EnumVariantDecl[];
  /** True when at least one variant carries typed payload fields (algebraic tagged union). */
  isPayloadEnum?: boolean;
  span: Span;
}

export interface BitsetFlagDecl {
  name: string;
  bit: number;
  mask: number;
  span: Span;
}

export interface BitsetDecl {
  doc?: string;
  name: string;
  backingType?: string;
  flags: BitsetFlagDecl[];
  allMask: number;
  span: Span;
}

export type FieldVisibility = "public" | "readonly" | "private";

export interface StructFieldDecl {
  doc?: string;
  name: string;
  typeName: string;
  defaultExpr?: Expr;
  visibility?: FieldVisibility;
  unitOwner?: string;
  span: Span;
}

export interface StructDecl {
  doc?: string;
  name: string;
  isObject?: boolean;
  /** C ABI layout options from `struct(c)`, `struct(c, packed)`, `struct(c, align: N)` (#49). */
  cLayout?: { packed?: boolean; align?: number };
  typeParams?: GenericParam[];
  parent?: string;
  fields: StructFieldDecl[];
  methods?: FnDecl[];
  invariants?: Expr[];
  unitOwner?: string;
  hasSubtypes?: boolean;
  isPayloadEnumStruct?: boolean;
  span: Span;
}

export interface UnitImplBlock {
  consts: ConstDecl[];
  vars?: VarDecl[];
  enums: EnumDecl[];
  bitsets: BitsetDecl[];
  structs: StructDecl[];
  impls: ImplDecl[];
  policies: PolicyDecl[];
  fns: FnDecl[];
  span: Span;
}

export interface UnitExportTable {
  alias: string;
  unitName: string;
  unitId: string;
  prefix: string;
  publicFns: Record<string, string>;
  publicConsts: Record<string, string>;
  publicStructs: Record<string, string>;
  publicEnums: Record<string, string>;
  publicBitsets: Record<string, string>;
  publicPolicies: Record<string, string>;
  privateNames: string[];
}

export interface ConstDecl {
  doc?: string;
  name: string;
  typeName?: string;
  value: Expr;
  span: Span;
}

export type ImplProtocol = "Display" | "Encode" | "Decode";

export interface ImplDecl {
  doc?: string;
  protocol: ImplProtocol;
  targetType: string;
  methods: FnDecl[];
  span: Span;
}

export interface Program {
  doc?: string;
  unitName?: string;
  /** Set to `"raw"` for `unit(raw) Name` native FFI units (#49). */
  unitMode?: "raw";
  unitOwner?: string;
  hasUnitInterface?: boolean;
  unitInterfaceDoc?: string;
  unitDeclsOutsideInterface?: Array<{ kind: string; name: string; span: Span }>;
  unitImpl?: UnitImplBlock;
  unitExports?: Record<string, UnitExportTable>;
  pendingDiagnostics?: Array<{ severity: "error" | "warning"; message: string; span?: Span }>;
  unitPrepared?: boolean;
  version?: string;
  uses: string[];
  imports: ImportDecl[];
  consts?: ConstDecl[];
  enums?: EnumDecl[];
  bitsets?: BitsetDecl[];
  structs?: StructDecl[];
  impls?: ImplDecl[];
  policies: PolicyDecl[];
  traits: TraitDecl[];
  contracts: ContractDecl[];
  hasTraits: Array<{ name: string; span: Span }>;
  views: ViewDecl[];
  globalOnHandlers: OnHandler[];
  globalTimers: TimerHandler[];
  fns: FnDecl[];
  externFns?: ExternFnDecl[];
  conditionalDecls?: ConditionalDeclBlock[];
  hostFns?: HostFnDecl[];
  migrations: MigrateDecl[];
  inputs: InputDecl[];
  vars: VarDecl[];
  secrets: SecretDecl[];
  frames: FrameDecl[];
  grammars: GrammarDecl[];
  invariants: Expr[];
  eventuallyProps: Expr[];
  ensures: Expr[];
  accepts: EventSig[];
  emits: EventSig[];
  states: StateDecl[];
  machines: MachineDecl[];
  protocols: ProtocolDecl[];
  edges: EdgeDefDecl[];
  flows: FlowDecl[];
  tests: TestDecl[];
  benches?: BenchDecl[];
  topStmts: Stmt[];
  initialState?: string;
  underContexts?: PolicyRef[];
  regionEntry?: Stmt[];
  regionExit?: Stmt[];
  stateHierarchy?: StateHierarchyNode[];
}

export interface StateHierarchyNode {
  name: string;
  shortName: string;
  parent?: string;
  isCompound: boolean;
  isFinal: boolean;
  isInitial: boolean;
  initialChild?: string;
}

export interface TestDecl {
  name: string;
  body: Stmt[];
  span: Span;
}

export interface BenchDecl {
  name: string;
  bytesPerOp?: number;
  body: Stmt[];
  span: Span;
}

export interface EventSig {
  name: string;
  params: Param[];
  span: Span;
}

export interface SecretDecl {
  name: string;
  init: Expr;
  span: Span;
}

export interface FrameDecl {
  doc?: string;
  name: string;
  fields: FrameFieldSpec[];
  maxBytes?: number;
  policyRef?: PolicyRef;
  span: Span;
}

export interface GrammarDecl {
  doc?: string;
  name: string;
  dialect: GrammarDialect;
  source: string;
  maxBytes?: number;
  policyRef?: PolicyRef;
  span: Span;
}

export type MachineContract = string;

export interface MachineDecl {
  doc?: string;
  name: string;
  contract?: MachineContract;
  params: Param[];
  underContexts?: PolicyRef[];
  program: Program;
  span: Span;
}

export interface ProtocolDecl {
  doc?: string;
  name: string;
  program: Program;
  span: Span;
}

export interface EdgeDefDecl {
  name: string;
  config: Array<{ key: string; value: Expr }>;
  span: Span;
}

export interface NodeCapAttenuation {
  shAllow?: string[];
  fsReadOnly?: string[];
  fsAllow?: string[];
  webAllow?: string[];
  netListen?: string[];
}

export interface FlowNodeDecl {
  name: string;
  machine: string;
  args: Expr[];
  namedArgs: Array<{ name: string; value: Expr }>;
  replicas: number | "auto";
  withCaps?: Array<{ key: string; value: Expr }>;
  capAttenuation?: NodeCapAttenuation;
  withPolicy?: PolicyRef;
  span: Span;
}

export interface PortRef {
  node: string;
  port?: string;
  span: Span;
}

export interface FlowEdgeDecl {
  from: PortRef;
  verb: SemanticEdgeVerb;
  targets: PortRef[];
  edgeTypeName?: string;
  policyRef?: PolicyRef;
  config: Array<{ key: string; value: Expr }>;
  span: Span;
}

export type SuperviseStrategy = "oneForOne" | "oneForAll" | "restForOne";
export type SuperviseEscalate = "halt" | "alert" | "drain";

export interface FlowSupervisePolicy {
  strategy: SuperviseStrategy;
  maxRestarts: number;
  windowMs: number;
  onEscalate: SuperviseEscalate;
  span: Span;
}

export interface FlowPlacementDecl {
  node: string;
  target: "cpu" | "pool" | "gpu";
  deviceOrWorkers: number;
  span: Span;
}

export interface FlowDecl {
  name: string;
  params?: FlowParamDecl[];
  supervise?: FlowSupervisePolicy;
  placements?: FlowPlacementDecl[];
  nodes: FlowNodeDecl[];
  wires: FlowEdgeDecl[];
  span: Span;
}

export interface InputDecl {
  doc?: string;
  name: string;
  typeName?: string;
  defaultExpr?: Expr;
  span: Span;
}

export interface VarDecl {
  doc?: string;
  name: string;
  typeName?: string;
  sealed: boolean;
  transient?: boolean;
  init: Expr;
  span: Span;
}

export interface Param {
  name: string;
  typeName?: string;
  mutable?: boolean;
  defaultExpr?: Expr;
}

export interface AlwaysHandler {
  guard?: Expr;
  action: Stmt[];
  target: TransitionTarget;
  span: Span;
}

export interface StateDecl {
  doc?: string;
  name: string;
  isFinal: boolean;
  isInitial?: boolean;
  params: Param[];
  underContexts?: PolicyRef[];
  vars: VarDecl[];
  invariants?: Expr[];
  entry: Stmt[];
  exit: Stmt[];
  body: Stmt[];
  children?: StateDecl[];
  historyDefault?: TransitionTarget;
  historyDefaultAction?: Stmt[];
  deepHistoryDefault?: TransitionTarget;
  deepHistoryDefaultAction?: Stmt[];
  parallelActiveExits?: Stmt[];
  childRun?: ChildRunDecl;
  concurrentRegion?: ConcurrentRegionDecl;
  onHandlers: OnHandler[];
  timers: TimerHandler[];
  alwaysHandlers?: AlwaysHandler[];
  span: Span;
}

export interface OnHandler {
  event: string; // "*" for wildcard
  params: string[];
  paramTypes?: Array<string | undefined>;
  guard?: Expr;
  underContexts?: PolicyRef[];
  action: Stmt[];
  target?: TransitionTarget;
  priorityOrder?: number;
  span: Span;
}

export interface TimerHandler {
  kind: "after" | "every";
  durationMs: number;
  durationRaw: string;
  backoffFactor?: number;
  backoffCapMs?: number;
  jitterPercent?: number;
  jitterMs?: number;
  attemptVar?: string;
  guard?: Expr;
  action: Stmt[];
  target?: TransitionTarget;
  priorityOrder?: number;
  span: Span;
}

export interface TransitionTarget {
  state: string;
  args: Expr[];
  internal?: boolean;
  span: Span;
}

export type Stmt =
  | { kind: "assign"; name: string; typeName?: string; op: "=" | "+=" | "-="; value: Expr; span: Span }
  | { kind: "index_assign"; target: Expr; index: Expr; op: "=" | "+=" | "-="; value: Expr; span: Span }
  | { kind: "var"; decl: VarDecl; span: Span }
  | { kind: "transition"; target: TransitionTarget; span: Span }
  | {
      kind: "repeat";
      body?: Stmt[];
      args?: Expr[];
      policyRef?: PolicyRef;
      inheritRetry?: boolean;
      until?: Expr;
      afterMs?: number;
      afterRaw?: string;
      backoffFactor?: number;
      backoffCapMs?: number;
      jitterPercent?: number;
      jitterMs?: number;
      max?: Expr;
      fallback?: TransitionTarget;
      fallbackBlock?: Stmt[];
      span: Span;
    }
  | { kind: "until"; cond: Expr; span: Span }
  | { kind: "emit"; port: string; args: Expr[]; moveArgIndices?: number[]; span: Span }
  | { kind: "raise"; event: string; args: Expr[]; span: Span }
  | { kind: "postpone"; span: Span }
  | { kind: "assert"; cond: Expr; message?: Expr; span: Span }
  | { kind: "mock"; target: string; params: string[]; body: Expr; span: Span }
  | { kind: "simulate"; seed?: Expr; body: Stmt[]; span: Span }
  | { kind: "defer"; onErrorOnly: boolean; body: Stmt[]; span: Span }
  | { kind: "commit"; span: Span }
  | { kind: "rollback"; reason?: Expr; span: Span }
  | { kind: "return"; value?: Expr; span: Span }
  | { kind: "break"; span: Span }
  | { kind: "continue"; span: Span }
  | { kind: "if"; cond: Expr; thenBranch: Stmt[]; elseBranch: Stmt[]; span: Span }
  | { kind: "for"; iterVar: string; iterable: Expr; body: Stmt[]; isParallel?: boolean; noFuelHoist?: boolean; span: Span }
  | { kind: "shared_decl"; name: string; elemType: string; size: number; span: Span }
  | { kind: "gpu_batch"; vars: Array<{ name: string; isVar: boolean }>; body: Stmt[]; span: Span }
  | { kind: "with_scope"; target: Expr; body: Stmt[]; span: Span }
  | { kind: "struct_inv_check"; structName: string; index: number; cond: Expr; span: Span }
  | { kind: "expr"; expr: Expr; span: Span };

export type StringPart =
  | { kind: "text"; value: string }
  | { kind: "expr"; expr: Expr };

export type ShellPart =
  | { kind: "word"; value: string }
  | { kind: "expr"; expr: Expr };

export type MatchPattern =
  | { kind: "wildcard"; span: Span }
  | { kind: "literal"; value: number | string | boolean | null; span: Span }
  | { kind: "enum_variant"; enumName: string; variant: string; args?: MatchPattern[]; span: Span }
  | { kind: "range"; start: number; end: number; inclusive: boolean; span: Span }
  | { kind: "binding"; name: string; span: Span }
  | { kind: "record"; structName?: string; fields: Array<{ key: string; pattern: MatchPattern }>; span: Span }
  | { kind: "list"; items: MatchPattern[]; rest?: string; span: Span }
  | { kind: "or"; patterns: MatchPattern[]; deprecatedPipe?: boolean; span: Span };

export interface MatchArm {
  pattern: MatchPattern;
  guard?: Expr;
  body: Stmt[];
  span: Span;
}

export type Expr =
  | { kind: "int"; value: number; raw?: string; span: Span }
  | { kind: "float"; value: number; span: Span }
  | { kind: "bool"; value: boolean; span: Span }
  | { kind: "null"; span: Span }
  | { kind: "bytes"; value: string; span: Span }
  | { kind: "cstr"; value: string; span: Span }
  | { kind: "bytes_lit"; hex: string; span: Span }
  | { kind: "string"; parts: StringPart[]; span: Span }
  | { kind: "raw"; tag: string; value: string; span: Span }
  | { kind: "ident"; name: string; span: Span }
  | { kind: "subject"; span: Span } // `.`
  | { kind: "subject_prop"; prop: string; span: Span } // `.prop`
  | { kind: "list"; items: Expr[]; span: Span }
  | { kind: "spread"; expr: Expr; span: Span }
  | { kind: "record"; entries: Array<{ key: string; spread?: boolean; value: Expr }>; span: Span }
  | { kind: "struct_lit"; structName: string; entries: Array<{ key: string; value: Expr }>; payloadVariant?: string; span: Span }
  | { kind: "struct_with"; base: Expr; entries: Array<{ key: string; value: Expr }>; span: Span }
  | {
      kind: "typed_array";
      elemType: string;
      sizeExpr?: Expr;
      fillExpr?: Expr;
      capExpr?: Expr;
      soa?: boolean;
      aos?: boolean;
      span: Span;
    }
  | { kind: "prop"; object: Expr; prop: string; span: Span }
  | { kind: "index"; object: Expr; index: Expr; span: Span }
  | { kind: "call"; callee: Expr; typeArgs?: string[]; args: Expr[]; namedArgs: Array<{ name: string; value: Expr }>; span: Span }
  | { kind: "shell"; parts: ShellPart[]; span: Span }
  | { kind: "cd"; dir: Expr; body: Stmt[]; span: Span }
  | { kind: "transact"; mode: "transact" | "sandbox"; body: Stmt[]; span: Span }
  | { kind: "within"; budget: Array<{ key: string; value: Expr }>; body: Stmt[]; span: Span }
  | { kind: "with_ctx"; contexts: PolicyRef[]; body: Stmt[]; span: Span }
  | {
      kind: "concurrent_expr";
      mode: "parallel" | "race";
      branches: Array<{ name: string; expr: Expr; span: Span }>;
      underContexts?: PolicyRef[];
      span: Span;
    }
  | { kind: "try_propagate"; expr: Expr; span: Span }
  | { kind: "try_block"; body: Stmt[]; span: Span }
  | { kind: "start"; target?: string; inputs?: Expr; withOpts?: Array<{ key: string; value: Expr }>; underContexts?: PolicyRef[]; span: Span }
  | { kind: "try"; expr: Expr; span: Span }
  | { kind: "unary"; op: "!" | "-"; expr: Expr; span: Span }
  | { kind: "binary"; op: string; left: Expr; right: Expr; span: Span }
  | { kind: "range"; start: Expr; end: Expr; inclusive: boolean; span: Span }
  | { kind: "quantifier"; op: "forall" | "exists"; iterVar: string; domain: Expr; body: Expr; span: Span }
  | { kind: "match"; subject: Expr; arms: MatchArm[]; span: Span }
  | { kind: "inline_wasm"; unsafe: boolean; rawWat: string; span: Span }
  | { kind: "ternary"; cond: Expr; thenExpr: Expr; elseExpr: Expr; span: Span }
  | { kind: "lambda"; params: string[]; body: Expr; span: Span }
  | { kind: "pipe"; left: Expr; stage: PipeStage; span: Span };

export type PipeStage =
  | { kind: "verb"; name: string; args: Expr[]; namedArgs: Array<{ name: string; value: Expr }>; underContexts?: PolicyRef[] }
  | { kind: "shell"; parts: ShellPart[]; underContexts?: PolicyRef[] }
  | { kind: "lambda"; params: string[]; body: Expr; underContexts?: PolicyRef[] };
