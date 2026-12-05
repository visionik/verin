import type {
  AlwaysHandler,
  ChildRunDecl,
  ConditionalDeclBlock,
  ConcurrentRegionDecl,
  BitsetDecl,
  BitsetFlagDecl,
  ConstDecl,
  ContractDecl,
  EdgeDefDecl,
  EnumDecl,
  EventSig,
  Expr,
  ExternFnDecl,
  ExternLinkSpec,
  FieldVisibility,
  FlowDecl,
  FlowEdgeDecl,
  FlowNodeDecl,
  FlowParamDecl,
  FlowPlacementDecl,
  FlowSupervisePolicy,
  FnDecl,
  FrameDecl,
  GenericParam,
  GrammarDecl,
  HostFnDecl,
  ImplDecl,
  ImplProtocol,
  ImportDecl,
  InputDecl,
  MachineDecl,
  MatchArm,
  MatchPattern,
  MigrateDecl,
  OnHandler,
  ParallelBranchDecl,
  Param,
  PipeStage,
  PolicyArg,
  PolicyDecl,
  PolicyRef,
  PortRef,
  Program,
  ProtocolDecl,
  SecretDecl,
  SemanticEdgeVerb,
  ShellPart,
  Span,
  StateDecl,
  Stmt,
  StringPart,
  StructDecl,
  StructFieldDecl,
  TimerHandler,
  TraitDecl,
  TransitionTarget,
  UnitImplBlock,
  VarDecl,
  ViewDecl,
} from "./ast.ts";
import type { FrameFieldSpec, GrammarDialect } from "./codec.ts";
import { lex, parseDurationMs, parseSizeBytes, type Token, type TokenKind } from "./lexer.ts";
import { splitGenericArgs } from "./generics.ts";
import { getTargetMatchKind } from "./target.ts";

export class ParseError extends Error {
  span: Span;
  constructor(message: string, span: Span) {
    super(`ParseError at ${span.line}:${span.col}: ${message}`);
    this.span = span;
  }
}

const EDGE_VERBS = new Set<SemanticEdgeVerb>([
  "feeds",
  "informs",
  "triggers",
  "gates",
  "cancels",
  "supervises",
  "compensates",
  "exchanges",
]);

export function parse(source: string): Program {
  const tokens = lex(source);
  const p = new Parser(tokens);
  return p.parseProgram();
}

export interface ResilientParseResult {
  program: Program;
  errors: ParseError[];
}

export function parseResilient(source: string): ResilientParseResult {
  try {
    return { program: parse(source), errors: [] };
  } catch (err) {
    if (err instanceof ParseError) {
      return {
        program: emptyProgram(),
        errors: [err],
      };
    }
    const span: Span = (err as { span?: Span }).span ?? { line: 1, col: 1 };
    return {
      program: emptyProgram(),
      errors: [new ParseError((err as Error).message, span)],
    };
  }
}

function emptyProgram(): Program {
  return {
    uses: [],
    imports: [],
    consts: [],
    enums: [],
    bitsets: [],
    structs: [],
    impls: [],
    policies: [],
    traits: [],
    contracts: [],
    hasTraits: [],
    views: [],
    globalOnHandlers: [],
    globalTimers: [],
    fns: [],
    migrations: [],
    inputs: [],
    vars: [],
    secrets: [],
    frames: [],
    grammars: [],
    invariants: [],
    eventuallyProps: [],
    ensures: [],
    accepts: [],
    emits: [],
    states: [],
    machines: [],
    protocols: [],
    edges: [],
    flows: [],
    tests: [],
    topStmts: [],
  };
}

function parseExprFromString(src: string): Expr {
  const tokens = lex(src);
  const p = new Parser(tokens);
  p.skipSeps();
  return p.parseExpr();
}

class Parser {
  private tokens: Token[];
  private pos = 0;
  private disallowArrowLambda = false;
  private disallowPostfixWith = false;
  private noStructLit = false;
  private inWithScope = 0;
  private multiTempSeq = 0;

  private inTestBlock = false;
  private parsedStructNames = new Set<string>();
  private parsedGenericTypeNames = new Set<string>();
  private activeTypeParams = new Set<string>();
  constructor(tokens: Token[]) {
    this.tokens = tokens;
    // Pre-scan `struct Name` / `struct Name[...]` / `enum Name[...]` declarations
    for (let i = 0; i + 1 < tokens.length; i++) {
      const kw = tokens[i]!;
      const nm = tokens[i + 1]!;
      if (kw.kind === "ident" && (kw.value === "struct" || kw.value === "object" || kw.value === "enum") && nm.kind === "ident") {
        if (tokens[i + 2]?.kind === "[") {
          this.parsedGenericTypeNames.add(nm.value);
        } else if (kw.value === "struct" || kw.value === "object") {
          this.parsedStructNames.add(nm.value);
        }
      }
    }
  }

  private peekBracketCloseOffset(startOff: number): number {
    if (this.peek(startOff).kind !== "[") return -1;
    let depth = 0;
    for (let off = startOff; ; off++) {
      const tk = this.peek(off);
      if (tk.kind === "eof") return -1;
      if (tk.kind === "[") depth++;
      else if (tk.kind === "]") {
        depth--;
        if (depth === 0) return off;
      }
    }
  }

  private parseBracketArgsRaw(): string {
    this.expect("[");
    let depth = 1;
    const parts: string[] = [];
    while (!this.check("eof") && depth > 0) {
      const tk = this.advance();
      if (tk.kind === "[") {
        depth++;
        parts.push("[");
      } else if (tk.kind === "]") {
        depth--;
        if (depth > 0) parts.push("]");
      } else if (tk.kind === "newline") {
        continue;
      } else if (tk.kind === ",") {
        parts.push(", ");
      } else if (tk.kind === "+" || tk.kind === "-" || tk.kind === "*" || tk.kind === "/" || tk.kind === "%") {
        parts.push(` ${tk.value} `);
      } else {
        parts.push(tk.value);
      }
    }
    return parts.join("").trim();
  }

  private parseGenericParams(): GenericParam[] | undefined {
    if (!this.check("[")) return undefined;
    this.advance();
    this.skipNewlines();
    const params: GenericParam[] = [];
    while (!this.check("]") && !this.check("eof")) {
      const pTok = this.expect("ident");
      let constType: string | undefined;
      if (this.check(":")) {
        this.advance();
        constType = this.parseTypeName();
      }
      params.push({ name: pTok.value, ...(constType ? { constType } : {}), span: pTok.span });
      this.skipNewlines();
      if (this.check(",")) {
        this.advance();
        this.skipNewlines();
      } else {
        break;
      }
    }
    this.expect("]");
    return params.length > 0 ? params : undefined;
  }

  private withTypeParams<T>(params: GenericParam[] | undefined, run: () => T): T {
    if (!params || params.length === 0) return run();
    const prev = new Set(this.activeTypeParams);
    for (const p of params) {
      if (!p.constType) this.activeTypeParams.add(p.name);
    }
    try {
      return run();
    } finally {
      this.activeTypeParams = prev;
    }
  }

  private peek(offset = 0): Token {
    return this.tokens[this.pos + offset] ?? this.tokens[this.tokens.length - 1];
  }

  private advance(): Token {
    const t = this.peek();
    if (this.pos < this.tokens.length - 1) this.pos++;
    return t;
  }

  private check(kind: TokenKind, value?: string): boolean {
    const t = this.peek();
    if (t.kind !== kind) return false;
    if (value !== undefined && t.value !== value) return false;
    return true;
  }

  private isKeyword(kw: string, offset = 0): boolean {
    const t = this.peek(offset);
    return t.kind === "ident" && t.value === kw;
  }

  private expect(kind: TokenKind, value?: string): Token {
    const t = this.peek();
    if (!this.check(kind, value)) {
      const want = value ? `'${value}'` : kind;
      throw new ParseError(`Expected ${want}, got ${t.kind} ('${t.value}')`, t.span);
    }
    return this.advance();
  }

  private expectKeyword(kw: string): Token {
    return this.expect("ident", kw);
  }

  skipSeps(): void {
    while (this.check("newline") || this.check(";")) this.advance();
  }

  private skipNewlines(): void {
    while (this.check("newline")) this.advance();
  }

  private peekPastNewlines(kind: TokenKind): boolean {
    let off = 0;
    while (this.peek(off).kind === "newline") off++;
    return this.peek(off).kind === kind;
  }

  private peekPastNewlinesFrom(startOff: number, kind: TokenKind): boolean {
    let off = startOff;
    while (this.peek(off).kind === "newline") off++;
    return this.peek(off).kind === kind;
  }

  private parseCondExpr(): Expr {
    const prev = this.noStructLit;
    this.noStructLit = true;
    try {
      return this.parseExpr();
    } finally {
      this.noStructLit = prev;
    }
  }

  private isStructLitAhead(startOff = 0): boolean {
    if (this.noStructLit) return false;
    if (this.peek(startOff).kind !== "{") return false;
    let off = startOff + 1;
    while (this.peek(off).kind === "newline") off++;
    const first = this.peek(off);
    if (first.kind === "}" || first.kind === "...") return true;
    if (first.kind === "ident") {
      let nextOff = off + 1;
      while (this.peek(nextOff).kind === "newline") nextOff++;
      const second = this.peek(nextOff);
      if (second.kind === ":" || second.kind === "," || second.kind === "}") return true;
    }
    return false;
  }

  private isNewlineDotChainAhead(): boolean {
    if (this.inWithScope > 0) return false;
    if (!this.check("newline")) return false;
    let off = 0;
    while (this.peek(off).kind === "newline") off++;
    const dot = this.peek(off);
    if (dot.kind !== "." && dot.kind !== "?.") return false;
    const next = this.peek(off + 1);
    if (next.kind !== "ident") return false;
    const after = this.peek(off + 2);
    if (
      after.kind === "=>" ||
      after.kind === "|" ||
      after.kind === "=" ||
      after.kind === "+=" ||
      after.kind === "-="
    ) {
      return false;
    }
    if (/^[A-Z]/.test(next.value)) return false;
    return true;
  }

  parseProgram(stopAtBrace = false): Program {
    const prog = emptyProgram();

    const collectDoc = (): string | undefined => {
      const lines: string[] = [];
      while (this.check("doc_comment")) {
        lines.push(this.advance().value);
        while (this.check("newline")) this.advance();
      }
      return lines.length > 0 ? lines.join("\n") : undefined;
    };

    this.skipSeps();
    let pendingDoc = collectDoc();
    let isFirstItem = true;

    while (!this.check("eof") && !(stopAtBrace && this.check("}"))) {
      if (this.check("doc_comment")) {
        const extra = collectDoc();
        pendingDoc = pendingDoc && extra ? `${pendingDoc}\n${extra}` : extra ?? pendingDoc;
        continue;
      }

      if (
        !stopAtBrace &&
        this.isKeyword("unit") &&
        ((this.peek(1).kind === "ident" &&
          this.peek(2).kind !== "=" &&
          this.peek(2).kind !== "(" &&
          this.peek(2).kind !== "+=" &&
          this.peek(2).kind !== "-=") ||
          (this.peek(1).kind === "(" &&
            this.peek(2).kind === "ident" &&
            this.peek(2).value === "raw" &&
            this.peek(3).kind === ")" &&
            this.peek(4).kind === "ident"))
      ) {
        if (isFirstItem && pendingDoc && !prog.doc) {
          prog.doc = pendingDoc;
          pendingDoc = undefined;
        }
        const uSpan = this.advance().span;
        if (this.check("(")) {
          this.advance();
          const modeTok = this.expect("ident");
          if (modeTok.value !== "raw") {
            throw new ParseError(`Unknown unit mode '${modeTok.value}'; expected 'raw'`, modeTok.span);
          }
          this.expect(")");
          prog.unitMode = "raw";
        }
        const uName = this.expect("ident").value;
        if (prog.unitName) {
          throw new ParseError(`Duplicate 'unit' declaration '${uName}' (already declared 'unit ${prog.unitName}')`, uSpan);
        }
        prog.unitName = uName;
      } else if (this.isKeyword("use")) {
        if (isFirstItem && pendingDoc && !prog.doc) {
          prog.doc = pendingDoc;
          pendingDoc = undefined;
        }
        const useSpan = this.advance().span;
        if (this.isModuleSpecifierAhead()) {
          prog.imports.push(this.parseImportDecl(useSpan));
        } else {
          const readCapName = (): string => {
            let cap = this.expect("ident").value;
            while (this.check(".") && this.peek(1).kind === "ident") {
              this.advance();
              cap += "." + this.expect("ident").value;
            }
            return cap;
          };
          prog.uses.push(readCapName());
          while (this.check(",")) {
            this.advance();
            prog.uses.push(readCapName());
          }
        }
      } else if (!stopAtBrace && this.isKeyword("interface") && this.peekPastNewlinesFrom(1, "{")) {
        if (prog.hasUnitInterface) {
          throw new ParseError("Duplicate 'interface { ... }' block in file", this.peek().span);
        }
        prog.hasUnitInterface = true;
        prog.unitInterfaceDoc = pendingDoc;
        pendingDoc = undefined;
        const ifaceBlock = this.parseUnitInterfaceBlock();
        prog.consts!.push(...ifaceBlock.consts);
        if (ifaceBlock.vars?.length) prog.vars.push(...ifaceBlock.vars);
        prog.enums!.push(...ifaceBlock.enums);
        prog.bitsets!.push(...ifaceBlock.bitsets);
        prog.structs!.push(...ifaceBlock.structs);
        prog.impls!.push(...ifaceBlock.impls);
        prog.policies.push(...ifaceBlock.policies);
        prog.traits.push(...ifaceBlock.traits);
        prog.contracts.push(...ifaceBlock.contracts);
        prog.fns.push(...ifaceBlock.fns);
      } else if (this.isKeyword("const") && this.peek(1).kind === "ident") {
        const d = this.parseConstDecl();
        d.doc = pendingDoc;
        pendingDoc = undefined;
        if (!stopAtBrace && prog.unitName) (prog.unitDeclsOutsideInterface ??= []).push({ kind: "const", name: d.name, span: d.span });
        prog.consts!.push(d);
      } else if (this.isKeyword("enum") && this.peek(1).kind === "ident") {
        const d = this.parseEnumDecl();
        d.doc = pendingDoc;
        pendingDoc = undefined;
        if (!stopAtBrace && prog.unitName) (prog.unitDeclsOutsideInterface ??= []).push({ kind: "enum", name: d.name, span: d.span });
        prog.enums!.push(d);
      } else if (
        this.isKeyword("bitset") &&
        this.peek(1).kind === "ident" &&
        (this.peek(2).kind === "{" || this.peek(2).kind === ":")
      ) {
        const d = this.parseBitsetDecl();
        d.doc = pendingDoc;
        pendingDoc = undefined;
        if (!stopAtBrace && prog.unitName) (prog.unitDeclsOutsideInterface ??= []).push({ kind: "bitset", name: d.name, span: d.span });
        prog.bitsets!.push(d);
      } else if (
        (this.isKeyword("struct") && (this.peek(1).kind === "ident" || this.peek(1).kind === "(")) ||
        (this.isKeyword("object") && this.peek(1).kind === "ident")
      ) {
        const d = this.parseStructDecl();
        d.doc = pendingDoc;
        pendingDoc = undefined;
        if (!stopAtBrace && prog.unitName) (prog.unitDeclsOutsideInterface ??= []).push({ kind: "struct", name: d.name, span: d.span });
        prog.structs!.push(d);
      } else if (
        this.peek().kind === "ident" &&
        this.peek().value === "impl" &&
        this.peek(1).kind === "ident" &&
        this.peek(2).kind === "ident" &&
        this.peek(2).value === "for"
      ) {
        const d = this.parseImplDecl();
        d.doc = pendingDoc;
        pendingDoc = undefined;
        if (!stopAtBrace && prog.unitName) (prog.unitDeclsOutsideInterface ??= []).push({ kind: "impl", name: `${d.protocol} for ${d.targetType}`, span: d.span });
        prog.impls!.push(d);
      } else if (!stopAtBrace && this.isKeyword("impl") && this.peekPastNewlinesFrom(1, "{")) {
        pendingDoc = undefined;
        const implBlock = this.parseUnitImplBlock();
        if (prog.unitImpl) {
          throw new ParseError("Duplicate 'impl { ... }' block in file", implBlock.span);
        }
        prog.unitImpl = implBlock;
      } else if (this.isKeyword("policy")) {
        const d = this.parsePolicyDecl();
        d.doc = pendingDoc;
        pendingDoc = undefined;
        if (!stopAtBrace && prog.unitName) (prog.unitDeclsOutsideInterface ??= []).push({ kind: "policy", name: d.name, span: d.span });
        prog.policies.push(d);
      } else if (this.isKeyword("trait")) {
        const d = this.parseTraitDecl();
        d.doc = pendingDoc;
        pendingDoc = undefined;
        prog.traits.push(d);
      } else if (this.isKeyword("contract")) {
        const d = this.parseContractDecl();
        d.doc = pendingDoc;
        pendingDoc = undefined;
        prog.contracts.push(d);
      } else if (this.isKeyword("edge") && this.peek(1).kind === "ident" && this.peek(2).kind === "=") {
        pendingDoc = undefined;
        prog.edges.push(this.parseEdgeDefDecl());
      } else if (this.isKeyword("has") && this.peek(1).kind === "ident") {
        pendingDoc = undefined;
        this.advance();
        while (true) {
          const t = this.expect("ident");
          prog.hasTraits.push({ name: t.value, span: t.span });
          if (this.check(",")) {
            this.advance();
            this.skipNewlines();
          } else {
            break;
          }
        }
      } else if (this.isKeyword("view") && this.peek(1).kind === "ident") {
        const d = this.parseViewDecl();
        d.doc = pendingDoc;
        pendingDoc = undefined;
        prog.views.push(d);
      } else if (this.isKeyword("on") && (this.peek(1).kind === "ident" || this.peek(1).kind === "*")) {
        pendingDoc = undefined;
        prog.globalOnHandlers.push(...this.parseOnHandlers());
      } else if ((this.isKeyword("after") || this.isKeyword("every")) && this.peek(1).kind === "duration") {
        pendingDoc = undefined;
        prog.globalTimers.push(this.parseTimerHandler());
      } else if (stopAtBrace && this.isKeyword("entry") && this.peek(1).kind === "{") {
        pendingDoc = undefined;
        this.advance();
        (prog.regionEntry ??= []).push(...this.parseBlock());
      } else if (stopAtBrace && this.isKeyword("exit") && this.peek(1).kind === "{") {
        pendingDoc = undefined;
        this.advance();
        (prog.regionExit ??= []).push(...this.parseBlock());
      } else if (
        this.isKeyword("extern") &&
        this.peek(1).kind === "string" &&
        this.peek(1).value === "C"
      ) {
        const decls = this.parseExternCDecls(pendingDoc);
        pendingDoc = undefined;
        (prog.externFns ??= []).push(...decls);
      } else if (
        this.isKeyword("export") &&
        ((this.peek(1).kind === "string" &&
          this.peek(1).value === "C" &&
          (this.isKeyword("fn", 2) || (this.isKeyword("pure", 2) && this.isKeyword("fn", 3)))) ||
          this.isKeyword("fn", 1) ||
          (this.isKeyword("pure", 1) && this.isKeyword("fn", 2)))
      ) {
        const expSpan = this.advance().span;
        let exportAbi: "C" | undefined;
        if (this.check("string") && this.peek().value === "C") {
          this.advance();
          exportAbi = "C";
        }
        let isPure = false;
        if (this.isKeyword("pure")) {
          this.advance();
          isPure = true;
        }
        const d = this.parseFnDecl(!stopAtBrace);
        d.isExported = true;
        if (exportAbi) d.exportAbi = exportAbi;
        if (isPure) {
          d.isPure = true;
          d.explicitPure = true;
        }
        d.span = expSpan;
        d.doc = pendingDoc;
        pendingDoc = undefined;
        if (!stopAtBrace && prog.unitName) (prog.unitDeclsOutsideInterface ??= []).push({ kind: "fn", name: d.name, span: d.span });
        prog.fns.push(d);
      } else if (this.isKeyword("pure") && this.isKeyword("fn", 1)) {
        const pureSpan = this.advance().span;
        const d = this.parseFnDecl(!stopAtBrace);
        d.isPure = true;
        d.explicitPure = true;
        d.span = pureSpan;
        d.doc = pendingDoc;
        pendingDoc = undefined;
        if (!stopAtBrace && prog.unitName) (prog.unitDeclsOutsideInterface ??= []).push({ kind: "fn", name: d.name, span: d.span });
        prog.fns.push(d);
      } else if (
        this.isKeyword("kernel") &&
        (this.isKeyword("fn", 1) || this.peek(1).kind === "(")
      ) {
        const kSpan = this.advance().span;
        let tileSize: [number, number, number] | undefined;
        if (this.check("(")) {
          this.advance(); // '('
          this.skipNewlines();
          if (this.isKeyword("tile")) {
            this.advance();
            this.expect(":");
          }
          const dims: number[] = [];
          const first = this.expect("int");
          dims.push(Number(first.value));
          while (this.peek().kind === "ident" && this.peek().value.startsWith("x")) {
            const xTok = this.advance().value;
            const parts = xTok.slice(1).split("x").filter(Boolean);
            if (parts.length === 0) {
              dims.push(Number(this.expect("int").value));
            } else {
              for (const p of parts) {
                const n = Number(p);
                if (!Number.isInteger(n) || n <= 0) {
                  throw new ParseError(`Invalid tile dimension '${xTok}' in kernel(...)`, kSpan);
                }
                dims.push(n);
              }
            }
          }
          this.skipNewlines();
          this.expect(")");
          tileSize = [dims[0] ?? 64, dims[1] ?? 1, dims[2] ?? 1];
        }
        const d = this.parseFnDecl(!stopAtBrace);
        d.isKernel = true;
        d.isPure = true;
        if (tileSize) d.tileSize = tileSize;
        d.span = kSpan;
        d.doc = pendingDoc;
        pendingDoc = undefined;
        if (!stopAtBrace && prog.unitName) (prog.unitDeclsOutsideInterface ??= []).push({ kind: "fn", name: d.name, span: d.span });
        prog.fns.push(d);
      } else if (this.isKeyword("host") && this.isKeyword("fn", 1)) {
        const d = this.parseHostFnDecl();
        d.doc = pendingDoc;
        pendingDoc = undefined;
        (prog.hostFns ??= []).push(d);
      } else if (this.isKeyword("fn")) {
        const d = this.parseFnDecl(!stopAtBrace);
        d.doc = pendingDoc;
        pendingDoc = undefined;
        if (!stopAtBrace && prog.unitName) (prog.unitDeclsOutsideInterface ??= []).push({ kind: "fn", name: d.name, span: d.span });
        prog.fns.push(d);
      } else if (this.isKeyword("version") && (this.peek(1).kind === "string" || this.peek(1).kind === "ident")) {
        pendingDoc = undefined;
        this.advance();
        prog.version = this.advance().value;
      } else if (this.isKeyword("migrate") && this.isKeyword("from", 1)) {
        pendingDoc = undefined;
        const mSpan = this.advance().span;
        this.expectKeyword("from");
        const verTok = this.peek();
        if (verTok.kind !== "ident" && verTok.kind !== "string") {
          throw new ParseError(`Expected version identifier after 'migrate from', got '${verTok.value}'`, verTok.span);
        }
        const fromVersion = this.advance().value;
        const body = this.parseBlock();
        prog.migrations.push({ fromVersion, body, span: mSpan });
      } else if (this.isKeyword("input")) {
        const d = this.parseInputDecl();
        d.doc = pendingDoc;
        pendingDoc = undefined;
        prog.inputs.push(d);
      } else if (this.isKeyword("secret")) {
        pendingDoc = undefined;
        prog.secrets.push(this.parseSecretDecl());
      } else if (this.isKeyword("frame")) {
        const d = this.parseFrameDecl();
        d.doc = pendingDoc;
        pendingDoc = undefined;
        prog.frames.push(d);
      } else if (this.isKeyword("grammar")) {
        const d = this.parseGrammarDecl();
        d.doc = pendingDoc;
        pendingDoc = undefined;
        prog.grammars.push(d);
      } else if (this.isKeyword("invariant")) {
        pendingDoc = undefined;
        this.advance();
        prog.invariants.push(this.parseExpr());
      } else if (this.isKeyword("eventually")) {
        pendingDoc = undefined;
        this.advance();
        prog.eventuallyProps.push(this.parseExpr());
      } else if (this.isKeyword("ensure")) {
        pendingDoc = undefined;
        this.advance();
        prog.ensures.push(this.parseExpr());
      } else if (this.isKeyword("accepts")) {
        pendingDoc = undefined;
        this.advance();
        prog.accepts.push(...this.parseEventSigList());
      } else if (this.isKeyword("emits")) {
        pendingDoc = undefined;
        this.advance();
        prog.emits.push(...this.parseEventSigList());
      } else if (this.isKeyword("machine")) {
        const d = this.parseMachineDecl();
        d.doc = pendingDoc;
        pendingDoc = undefined;
        prog.machines.push(d);
      } else if (this.isKeyword("protocol")) {
        const d = this.parseProtocolDecl();
        d.doc = pendingDoc;
        pendingDoc = undefined;
        prog.protocols.push(d);
      } else if (this.isKeyword("flow")) {
        pendingDoc = undefined;
        prog.flows.push(this.parseFlowDecl());
      } else if (this.isKeyword("test") && this.peek(1).kind === "string") {
        pendingDoc = undefined;
        const span = this.advance().span;
        const name = this.expect("string").value;
        const prevTest = this.inTestBlock;
        this.inTestBlock = true;
        let body: Stmt[];
        try {
          body = this.parseBlock();
        } finally {
          this.inTestBlock = prevTest;
        }
        prog.tests.push({ name, body, span });
      } else if (this.isKeyword("bench") && this.peek(1).kind === "string") {
        pendingDoc = undefined;
        const span = this.advance().span;
        const name = this.expect("string").value;
        let bytesPerOp: number | undefined;
        if (this.check("(")) {
          this.advance();
          this.skipNewlines();
          while (!this.check(")") && !this.check("eof")) {
            const k = this.expect("ident").value;
            this.expect(":");
            const vTok = this.advance();
            if (k === "bytes" || k === "size") {
              if (vTok.kind === "int") bytesPerOp = Number(vTok.value);
              else if (vTok.kind === "size") bytesPerOp = parseSizeBytes(vTok.value);
            }
            this.skipNewlines();
            if (this.check(",")) { this.advance(); this.skipNewlines(); } else break;
          }
          this.expect(")");
        }
        if (bytesPerOp === undefined) {
          const sm = name.match(/\b(\d+(?:\.\d+)?)\s*(GB|MB|KB|B)\b/i);
          if (sm) {
            const mult =
              sm[2]!.toUpperCase() === "GB" ? 1024 * 1024 * 1024
              : sm[2]!.toUpperCase() === "MB" ? 1024 * 1024
              : sm[2]!.toUpperCase() === "KB" ? 1024
              : 1;
            bytesPerOp = Math.round(Number(sm[1]) * mult);
          }
        }
        const body = this.parseBlock();
        (prog.benches ??= []).push({ name, ...(bytesPerOp !== undefined ? { bytesPerOp } : {}), body, span });
      } else if (this.isKeyword("initial") && this.peek(1).kind === ":") {
        pendingDoc = undefined;
        this.advance();
        this.advance();
        let initName = this.expect("ident").value;
        while (this.check(".") && this.peek(1).kind === "ident") {
          this.advance();
          initName += "." + this.expect("ident").value;
        }
        prog.initialState = initName;
      } else if (this.isKeyword("initial") && this.isKeyword("state", 1)) {
        const d = this.parseStateDecl(false, true);
        d.doc = pendingDoc;
        pendingDoc = undefined;
        prog.initialState = d.name;
        prog.states.push(d);
      } else if (this.isKeyword("sealed") && this.isKeyword("var", 1)) {
        const ds = this.parseVarDecls(true, false);
        if (ds[0]) ds[0].doc = pendingDoc;
        pendingDoc = undefined;
        prog.vars.push(...ds);
      } else if (this.isKeyword("transient") && this.isKeyword("var", 1)) {
        const ds = this.parseVarDecls(false, true);
        if (ds[0]) ds[0].doc = pendingDoc;
        pendingDoc = undefined;
        prog.vars.push(...ds);
      } else if (this.isKeyword("var")) {
        const ds = this.parseVarDecls(false, false);
        if (ds[0]) ds[0].doc = pendingDoc;
        pendingDoc = undefined;
        prog.vars.push(...ds);
      } else if (this.isKeyword("final") && this.isKeyword("state", 1)) {
        const d = this.parseStateDecl(true);
        d.doc = pendingDoc;
        pendingDoc = undefined;
        prog.states.push(d);
      } else if (this.isKeyword("state")) {
        const d = this.parseStateDecl(false);
        d.doc = pendingDoc;
        pendingDoc = undefined;
        prog.states.push(d);
      } else if (this.isKeyword("if") && this.isTargetCondAhead()) {
        pendingDoc = undefined;
        (prog.conditionalDecls ??= []).push(this.parseConditionalIfDecl());
      } else if (
        this.isKeyword("match") &&
        this.peek(1).kind === "ident" &&
        this.peek(1).value === "target"
      ) {
        pendingDoc = undefined;
        (prog.conditionalDecls ??= []).push(this.parseConditionalMatchDecl());
      } else {
        if (isFirstItem && pendingDoc && !prog.doc) {
          prog.doc = pendingDoc;
          pendingDoc = undefined;
        }
        prog.topStmts.push(...this.parseStmts());
      }
      isFirstItem = false;
      this.skipSeps();
    }

    if (pendingDoc && !prog.doc) prog.doc = pendingDoc;
    return prog;
  }

  private isModuleSpecifierAhead(): boolean {
    const t = this.peek();
    if (t.kind === "string" || t.kind === "." || t.kind === "..") return true;
    if (t.kind === "ident" && this.peek(1).kind === "/") return true;
    return false;
  }

  private parseImportDecl(span: Span): ImportDecl {
    let specifier = "";
    if (this.check("string")) {
      specifier = this.advance().value;
    } else {
      // Collect path tokens like `./lib/http`, `../utils.st`, `acp/client`
      while (
        !this.check("newline") &&
        !this.check(";") &&
        !this.check("eof") &&
        !this.check("}") &&
        !this.isKeyword("as")
      ) {
        const tok = this.peek();
        if (
          tok.kind === "." ||
          tok.kind === ".." ||
          tok.kind === "/" ||
          tok.kind === "-" ||
          tok.kind === "ident" ||
          tok.kind === "int"
        ) {
          specifier += this.advance().value;
        } else {
          break;
        }
      }
      if (!specifier) {
        throw new ParseError("Expected module path after 'use'", this.peek().span);
      }
    }
    let alias: string | undefined;
    if (this.isKeyword("as")) {
      this.advance();
      alias = this.expect("ident").value;
    }
    return { specifier, alias, span };
  }

  private parseFnDecl(allowBodyless = false, allowOmittedSig = false, mustBeBodyless = false): FnDecl {
    const span = this.expectKeyword("fn").span;
    let name = this.expect("ident").value;
    while (this.check(".") && this.peek(1).kind === "ident") {
      this.advance();
      name += "." + this.expect("ident").value;
    }
    const typeParams = this.parseGenericParams();
    // TP7 omitted-signature implementation body: `fn Store.get.cost { ... }` or `fn get.cost = expr`
    if (allowOmittedSig && !typeParams && !this.check("(") && (this.check("{") || this.check("="))) {
      if (this.check("=")) {
        this.advance();
        this.skipNewlines();
        const expr = this.parseExpr();
        return { name, params: [], returnType: undefined, body: [{ kind: "expr", expr, span: expr.span }], omittedSig: true, span };
      }
      const body = this.parseBlock();
      return { name, params: [], returnType: undefined, body, omittedSig: true, span };
    }
    return this.withTypeParams(typeParams, () => {
      const params = this.parseParamList();
      let returnType: string | undefined;
      if (this.check(":")) {
        this.advance();
        returnType = this.parseTypeName();
      }
      if (mustBeBodyless) {
        if (this.check("{") || this.check("=")) {
          throw new ParseError(
            `Function '${name}' inside 'interface { ... }' must be signature-only (move its body into 'impl { ... }')`,
            this.peek().span,
          );
        }
        return { name, ...(typeParams ? { typeParams } : {}), params, returnType, body: [], isBodyless: true, span };
      }
      if (this.check("=")) {
        this.advance();
        this.skipNewlines();
        const expr = this.parseExpr();
        return { name, ...(typeParams ? { typeParams } : {}), params, returnType, body: [{ kind: "expr", expr, span: expr.span }], span };
      }
      if (this.check("{")) {
        const body = this.parseBlock();
        return { name, ...(typeParams ? { typeParams } : {}), params, returnType, body, span };
      }
      if (allowBodyless) {
        return { name, ...(typeParams ? { typeParams } : {}), params, returnType, body: [], isBodyless: true, span };
      }
      const body = this.parseBlock();
      return { name, ...(typeParams ? { typeParams } : {}), params, returnType, body, span };
    });
  }

  private parseHostFnDecl(): HostFnDecl {
    const span = this.expectKeyword("host").span;
    this.expectKeyword("fn");
    const name = this.expect("ident").value;
    const params = this.parseParamList();
    let returnType: string | undefined;
    if (this.check(":")) {
      this.advance();
      returnType = this.parseTypeName();
    }
    const ensures: Expr[] = [];
    while (true) {
      let off = 0;
      while (this.peek(off).kind === "newline") off++;
      const tok = this.peek(off);
      if (tok.kind === "ident" && (tok.value === "ensures" || tok.value === "ensure")) {
        this.skipNewlines();
        this.advance();
        ensures.push(this.parseExpr());
      } else {
        break;
      }
    }
    return { name, params, returnType, ensures, span };
  }

  private parseEventSigList(): EventSig[] {
    const out: EventSig[] = [];
    while (true) {
      const nameTok = this.expect("ident");
      const params = this.check("(") ? this.parseParamList() : [];
      out.push({ name: nameTok.value, params, span: nameTok.span });
      if (this.check(",")) {
        this.advance();
        this.skipNewlines();
      } else {
        break;
      }
    }
    return out;
  }

  private parseSecretDecl(): SecretDecl {
    const span = this.expectKeyword("secret").span;
    const name = this.expect("ident").value;
    this.expect("=");
    const init = this.parseExpr();
    return { name, init, span };
  }

  private parseFrameDecl(): FrameDecl {
    const span = this.expectKeyword("frame").span;
    const name = this.expect("ident").value;
    let maxBytes: number | undefined;
    let policyRef: PolicyRef | undefined;
    if (this.check("(")) {
      const pargs = this.parsePolicyArgs();
      for (const a of pargs) {
        if ((a.key === "maxBytes" || a.key === "max_bytes") && a.value.kind === "int") maxBytes = a.value.value;
      }
      policyRef = { name: "frame", args: pargs, span };
    } else if (this.isKeyword("under")) {
      this.advance();
      policyRef = this.parsePolicyRef();
    }
    this.expect("{");
    const fields: FrameFieldSpec[] = [];
    this.skipSeps();
    while (!this.check("}") && !this.check("eof")) {
      const fName = this.expect("ident").value;
      this.expect(":");
      let fType = this.expect("ident").value;
      if (this.check("[")) {
        this.advance();
        const lenTok = this.advance();
        this.expect("]");
        fType += `[${lenTok.value}]`;
      }
      fields.push({ name: fName, type: fType });
      if (this.check(",")) this.advance();
      this.skipSeps();
    }
    this.expect("}");
    return { name, fields, maxBytes, policyRef, span };
  }

  private parseViewDecl(): ViewDecl {
    const span = this.expectKeyword("view").span;
    const name = this.expect("ident").value;
    const params = this.check("(") ? this.parseParamList() : [];
    let typeName: string | undefined;
    if (this.check(":")) {
      this.advance();
      typeName = this.parseTypeName();
    }
    let body: Stmt[];
    if (this.check("=")) {
      this.advance();
      this.skipNewlines();
      const expr = this.parseExpr();
      body = [{ kind: "expr", expr, span: expr.span }];
    } else {
      body = this.parseBlock();
    }
    return { name, params, typeName, body, span };
  }

  private parseTraitDecl(): TraitDecl {
    const span = this.expectKeyword("trait").span;
    const name = this.expect("ident").value;
    this.expect("{");
    const program = this.parseProgram(true);
    this.expect("}");
    return { name, program, span };
  }

  private parseContractDecl(): ContractDecl {
    const span = this.expectKeyword("contract").span;
    const name = this.expect("ident").value;
    this.expect("{");
    const accepts: EventSig[] = [];
    const emits: EventSig[] = [];
    const views: Array<{ name: string; typeName?: string; span: Span }> = [];
    const invariants: Expr[] = [];
    this.skipSeps();
    while (!this.check("}") && !this.check("eof")) {
      if (this.isKeyword("accepts")) {
        this.advance();
        accepts.push(...this.parseEventSigList());
      } else if (this.isKeyword("emits")) {
        this.advance();
        emits.push(...this.parseEventSigList());
      } else if (this.isKeyword("view")) {
        this.advance();
        const vTok = this.expect("ident");
        let typeName: string | undefined;
        if (this.check(":")) {
          this.advance();
          typeName = this.expect("ident").value;
        }
        views.push({ name: vTok.value, typeName, span: vTok.span });
      } else if (this.isKeyword("invariant")) {
        this.advance();
        invariants.push(this.parseExpr());
      } else {
        throw new ParseError(
          `Expected 'accepts', 'emits', 'view', or 'invariant' in contract '${name}', got '${this.peek().value}'`,
          this.peek().span,
        );
      }
      this.skipSeps();
    }
    this.expect("}");
    return { name, accepts, emits, views, invariants, span };
  }

  private parsePolicyDecl(): PolicyDecl {
    const span = this.expectKeyword("policy").span;
    const name = this.expect("ident").value;
    this.expect("=");
    const items: PolicyRef[] = [this.parsePolicyRef()];
    while (this.check(",")) {
      this.advance();
      this.skipNewlines();
      items.push(this.parsePolicyRef());
    }
    return { name, items, span };
  }

  private parsePolicyRef(): PolicyRef {
    const first = this.expect("ident");
    let name = first.value;
    while (this.check(".")) {
      this.advance();
      name += "." + this.expect("ident").value;
    }
    const args: PolicyArg[] = this.check("(") ? this.parsePolicyArgs() : [];
    return { name, args, span: first.span };
  }

  private parsePolicyArgValue(): { value: Expr; raw?: string } {
    const tok = this.peek();
    if (tok.kind === "duration") {
      this.advance();
      return { value: { kind: "int", value: parseDurationMs(tok.value), span: tok.span }, raw: tok.value };
    }
    if (tok.kind === "size") {
      this.advance();
      return { value: { kind: "int", value: parseSizeBytes(tok.value), span: tok.span }, raw: tok.value };
    }
    if (tok.kind === "int" || tok.kind === "float") {
      const next = this.peek(1);
      if (next.kind === "ident" && next.value === "x") {
        this.advance();
        this.advance();
        return { value: { kind: "float", value: Number(tok.value), span: tok.span }, raw: `${tok.value}x` };
      }
      if (next.kind === "%") {
        this.advance();
        this.advance();
        return { value: { kind: "float", value: Number(tok.value), span: tok.span }, raw: `${tok.value}%` };
      }
    }
    return { value: this.parseExpr() };
  }

  private parsePolicyArgs(): PolicyArg[] {
    this.expect("(");
    const args: PolicyArg[] = [];
    this.skipNewlines();
    while (!this.check(")") && !this.check("eof")) {
      if (this.check("ident") && this.peek(1).kind === ":") {
        const key = this.advance().value;
        this.expect(":");
        const { value, raw } = this.parsePolicyArgValue();
        args.push({ key, value, raw });
      } else {
        const { value, raw } = this.parsePolicyArgValue();
        args.push({ key: "_value", value, raw });
      }
      this.skipNewlines();
      if (this.check(",")) {
        this.advance();
        this.skipNewlines();
      } else {
        break;
      }
    }
    this.expect(")");
    return args;
  }

  private parseGrammarDecl(): GrammarDecl {
    const span = this.expectKeyword("grammar").span;
    const name = this.expect("ident").value;
    this.expect(":");
    const dialectTok = this.expect("ident");
    if (dialectTok.value !== "abnf" && dialectTok.value !== "ebnf" && dialectTok.value !== "docopt") {
      throw new ParseError(`Grammar dialect must be 'abnf', 'ebnf', or 'docopt', got '${dialectTok.value}'`, dialectTok.span);
    }
    const dialect = dialectTok.value as GrammarDialect;
    let maxBytes: number | undefined;
    let policyRef: PolicyRef | undefined;
    if (this.check("(")) {
      const pargs = this.parsePolicyArgs();
      for (const a of pargs) {
        if ((a.key === "maxBytes" || a.key === "max_bytes") && a.value.kind === "int") {
          maxBytes = a.value.value;
        }
      }
      policyRef = { name: "grammar", args: pargs, span };
    } else if (this.isKeyword("under")) {
      this.advance();
      policyRef = this.parsePolicyRef();
    } else if (this.check("{")) {
      this.advance();
      this.skipSeps();
      while (!this.check("}") && !this.check("eof")) {
        const k = this.expect("ident").value;
        this.expect(":");
        const v = this.advance();
        if (k === "maxBytes" || k === "max_bytes") {
          maxBytes = v.kind === "size" ? parseSizeBytes(v.value) : Number(v.value);
        }
        if (this.check(",")) this.advance();
        this.skipSeps();
      }
      this.expect("}");
    }
    const rawTok = this.expect("raw");
    return { name, dialect, source: rawTok.value, maxBytes, policyRef, span };
  }

  private parsePolicyRefList(): PolicyRef[] {
    this.expectKeyword("under");
    const refs: PolicyRef[] = [this.parsePolicyRef()];
    while (this.check(",")) {
      this.advance();
      this.skipNewlines();
      refs.push(this.parsePolicyRef());
    }
    return refs;
  }

  private parseMachineDecl(): MachineDecl {
    const span = this.expectKeyword("machine").span;
    const name = this.expect("ident").value;
    const params = this.check("(") ? this.parseParamList() : [];
    let contract: MachineDecl["contract"];
    if (this.check(":")) {
      this.advance();
      const cTok = this.expect("ident");
      contract = cTok.value;
    }
    let underContexts: PolicyRef[] | undefined;
    if (this.isKeyword("under")) {
      underContexts = this.parsePolicyRefList();
    }
    this.expect("{");
    const program = this.parseProgram(true);
    this.expect("}");
    if (underContexts) {
      program.underContexts = underContexts;
    }
    for (const p of params) {
      if (!program.inputs.some((i) => i.name === p.name)) {
        program.inputs.push({ name: p.name, typeName: p.typeName, defaultExpr: p.defaultExpr, span });
      }
    }
    return { name, contract, params, underContexts, program, span };
  }

  private parseProtocolDecl(): ProtocolDecl {
    const span = this.expectKeyword("protocol").span;
    const name = this.expect("ident").value;
    this.expect("{");
    const program = this.parseProgram(true);
    this.expect("}");
    return { name, program, span };
  }

  private parseEdgeDefDecl(): EdgeDefDecl {
    const span = this.expectKeyword("edge").span;
    const name = this.expect("ident").value;
    this.expect("=");
    const rec = this.parseRecordEntries();
    return { name, config: rec, span };
  }

  private parseFlowDecl(): FlowDecl {
    const span = this.expectKeyword("flow").span;
    const name = this.expect("ident").value;
    const params: FlowParamDecl[] = [];
    if (this.check("(")) {
      this.advance();
      this.skipNewlines();
      while (!this.check(")") && !this.check("eof")) {
        const pTok = this.expect("ident");
        let contractName: string | undefined;
        if (this.check(":")) {
          this.advance();
          contractName = this.expect("ident").value;
        }
        let defaultMachine: string | undefined;
        const defaultArgs: Expr[] = [];
        const defaultNamedArgs: Array<{ name: string; value: Expr }> = [];
        if (this.check("=")) {
          this.advance();
          defaultMachine = this.expect("ident").value;
          if (this.check("(")) this.parseCallArgs(defaultArgs, defaultNamedArgs);
        }
        params.push({ name: pTok.value, contractName, defaultMachine, defaultArgs, defaultNamedArgs, span: pTok.span });
        this.skipNewlines();
        if (this.check(",")) { this.advance(); this.skipNewlines(); }
        else break;
      }
      this.expect(")");
    }
    this.expect("{");
    const nodes: FlowNodeDecl[] = [];
    const wires: FlowEdgeDecl[] = [];
    const placements: FlowPlacementDecl[] = [];
    let supervise: FlowSupervisePolicy | undefined;
    this.skipSeps();

    while (!this.check("}") && !this.check("eof")) {
      // Optional topology placement block (occam PLACED PAR): `place { Ingest -> cpu(0); Decode -> pool(4); Filter -> gpu(0) }`
      if (this.isKeyword("place") && this.peek(1).kind === "{") {
        this.advance();
        this.expect("{");
        this.skipSeps();
        while (!this.check("}") && !this.check("eof")) {
          const nTok = this.expect("ident");
          this.expect("->");
          const tTok = this.expect("ident");
          if (tTok.value !== "cpu" && tTok.value !== "pool" && tTok.value !== "gpu") {
            throw new ParseError(
              `Invalid placement target '${tTok.value}' in 'place { ... }' (expected 'cpu(n)', 'pool(n)', or 'gpu(n)')`,
              tTok.span,
            );
          }
          this.expect("(");
          const idxTok = this.expect("int");
          this.expect(")");
          placements.push({
            node: nTok.value,
            target: tTok.value,
            deviceOrWorkers: Number(idxTok.value),
            span: nTok.span,
          });
          if (this.check(",")) this.advance();
          this.skipSeps();
        }
        this.expect("}");
      } else if (this.isKeyword("supervise") && this.peek(1).kind === "{") {
        const supSpan = this.advance().span;
        this.expect("{");
        let strategy: FlowSupervisePolicy["strategy"] = "oneForOne";
        let maxRestarts = 3;
        let windowMs = 10_000;
        let onEscalate: FlowSupervisePolicy["onEscalate"] = "halt";
        this.skipSeps();
        while (!this.check("}") && !this.check("eof")) {
          const kTok = this.expect("ident");
          this.expect(":");
          const k = kTok.value;
          if (k === "strategy") {
            const vTok = this.expect("ident");
            if (vTok.value !== "oneForOne" && vTok.value !== "oneForAll" && vTok.value !== "restForOne") {
              throw new ParseError(`Invalid supervise strategy '${vTok.value}' (expected oneForOne, oneForAll, or restForOne)`, vTok.span);
            }
            strategy = vTok.value;
          } else if (k === "maxRestarts") {
            maxRestarts = Number(this.expect("int").value);
          } else if (k === "window") {
            const wTok = this.peek();
            if (wTok.kind === "duration") {
              this.advance();
              windowMs = parseDurationMs(wTok.value);
            } else {
              windowMs = Number(this.expect("int").value);
            }
          } else if (k === "onEscalate") {
            const eTok = this.expect("ident");
            if (eTok.value !== "halt" && eTok.value !== "alert" && eTok.value !== "drain") {
              throw new ParseError(`Invalid supervise onEscalate '${eTok.value}' (expected halt, alert, or drain)`, eTok.span);
            }
            onEscalate = eTok.value;
          } else {
            throw new ParseError(`Unknown supervise option '${k}'`, kTok.span);
          }
          if (this.check(",")) this.advance();
          this.skipSeps();
        }
        this.expect("}");
        supervise = { strategy, maxRestarts, windowMs, onEscalate, span: supSpan };
      } else if (this.check("ident") && this.peek().value === "nodes" && this.peek(1).kind === "{") {
        // Optional grouped `nodes { ... }` block inside `flow`
        this.advance();
        this.expect("{");
        this.skipSeps();
        while (!this.check("}") && !this.check("eof")) {
          nodes.push(this.parseFlowNodeDecl());
          this.skipSeps();
        }
        this.expect("}");
      } else if (this.check("ident") && (this.peek().value === "wire" || this.peek().value === "wires") && this.peek(1).kind === "{") {
        // Optional grouped `wire { ... }` block inside `flow`
        this.advance();
        this.expect("{");
        this.skipSeps();
        while (!this.check("}") && !this.check("eof")) {
          this.parseFlowWireStmt(wires);
          this.skipSeps();
        }
        this.expect("}");
      } else if (this.check("ident") && this.peek(1).kind === "=") {
        nodes.push(this.parseFlowNodeDecl());
      } else {
        this.parseFlowWireStmt(wires);
      }
      this.skipSeps();
    }

    this.expect("}");
    return {
      name,
      params: params.length > 0 ? params : undefined,
      ...(supervise ? { supervise } : {}),
      ...(placements.length > 0 ? { placements } : {}),
      nodes,
      wires,
      span,
    };
  }

  private parseFlowNodeDecl(): FlowNodeDecl {
    const nTok = this.expect("ident");
    this.expect("=");
    const machineName = this.expect("ident").value;
    const args: Expr[] = [];
    const namedArgs: Array<{ name: string; value: Expr }> = [];
    if (this.check("(")) this.parseCallArgs(args, namedArgs);
    let replicas: number | "auto" = 1;
    if (this.check("*")) {
      this.advance();
      if (this.isKeyword("auto")) {
        this.advance();
        replicas = "auto";
      } else {
        const rTok = this.expect("int");
        replicas = Number(rTok.value);
        if (!Number.isInteger(replicas) || replicas < 1) {
          throw new ParseError(`Replica count must be a positive integer or 'auto', got '${rTok.value}'`, rTok.span);
        }
      }
    }
    let withCaps: Array<{ key: string; value: Expr }> | undefined;
    let withPolicy: PolicyRef | undefined;
    while (true) {
      if (this.isKeyword("with") && this.peek(1).kind === "{") {
        throw new ParseError(
          "Use 'under caps(...)' or 'under <Policy>' instead of 'with { ... }' on flow nodes ('with' is reserved for 'with target { ... }' blocks)",
          this.peek().span,
        );
      } else if (this.isKeyword("under")) {
        this.advance();
        const refs: PolicyRef[] = [this.parsePolicyRef()];
        while (this.check(",")) {
          this.advance();
          this.skipNewlines();
          refs.push(this.parsePolicyRef());
        }
        for (const ref of refs) {
          if (ref.name === "caps") {
            const entries = ref.args.map((a) => ({ key: a.key, value: a.value }));
            withCaps = withCaps ? [...withCaps, ...entries] : entries;
          } else {
            withPolicy = ref;
          }
        }
      } else if (
        this.check("newline") &&
        ((this.peek(1).kind === "ident" && this.peek(1).value === "with" && this.peek(2).kind === "{") ||
          (this.peek(1).kind === "ident" && this.peek(1).value === "under"))
      ) {
        this.advance();
      } else {
        break;
      }
    }
    return {
      name: nTok.value,
      machine: machineName,
      args,
      namedArgs,
      replicas,
      withCaps,
      withPolicy,
      span: nTok.span,
    };
  }

  private parsePortRefList(): PortRef[] {
    if (this.check("[")) {
      this.advance();
      this.skipNewlines();
      const refs: PortRef[] = [];
      while (!this.check("]") && !this.check("eof")) {
        refs.push(this.parsePortRef());
        this.skipNewlines();
        if (this.check(",")) {
          this.advance();
          this.skipNewlines();
        } else {
          break;
        }
      }
      this.expect("]");
      return refs;
    }
    const refs: PortRef[] = [this.parsePortRef()];
    while (this.check(",")) {
      this.advance();
      refs.push(this.parsePortRef());
    }
    return refs;
  }

  private parseFlowWireStmt(wires: FlowEdgeDecl[]): void {
    // Per-node multi-output port wiring block:
    //   fetch {
    //     ok  ==> build.in : FastPipe
    //     err ==> dlq.in
    //   }
    if (this.check("ident") && this.peek(1).kind === "{") {
      const nodeTok = this.advance();
      this.expect("{");
      this.skipSeps();
      while (!this.check("}") && !this.check("eof")) {
        const portNames: Array<{ name: string; span: Span }> = [];
        if (this.check("[")) {
          this.advance();
          this.skipNewlines();
          while (!this.check("]") && !this.check("eof")) {
            const pTok = this.expect("ident");
            portNames.push({ name: pTok.value, span: pTok.span });
            this.skipNewlines();
            if (this.check(",")) {
              this.advance();
              this.skipNewlines();
            } else {
              break;
            }
          }
          this.expect("]");
        } else {
          const pTok = this.expect("ident");
          portNames.push({ name: pTok.value, span: pTok.span });
        }
        const verb = this.parseEdgeVerb();
        const targets = this.parsePortRefList();
        let edgeTypeName: string | undefined;
        let policyRef: PolicyRef | undefined;
        while (true) {
          if (!edgeTypeName && this.check(":")) {
            this.advance();
            edgeTypeName = this.expect("ident").value;
          } else if (!policyRef && this.isKeyword("under")) {
            this.advance();
            policyRef = this.parsePolicyRef();
          } else {
            break;
          }
        }
        for (const p of portNames) {
          wires.push({
            from: { node: nodeTok.value, port: p.name, span: p.span },
            verb,
            targets,
            edgeTypeName,
            policyRef,
            config: [],
            span: p.span,
          });
        }
        this.skipSeps();
      }
      this.expect("}");
      return;
    }

    // Fan-in `[a.err, b.err] ==> dlq.in` or single/chained `a.out ==> [b.in, c.in]` / `a ==> b ==> c`
    let sources: PortRef[] = this.check("[") ? this.parsePortRefList() : [this.parsePortRef()];
    while (true) {
      const verb = this.parseEdgeVerb();
      const targets = this.parsePortRefList();
      let edgeTypeName: string | undefined;
      let policyRef: PolicyRef | undefined;
      while (true) {
        if (!edgeTypeName && this.check(":")) {
          this.advance();
          edgeTypeName = this.expect("ident").value;
        } else if (!policyRef && this.isKeyword("under")) {
          this.advance();
          policyRef = this.parsePolicyRef();
        } else {
          break;
        }
      }
      for (const from of sources) {
        wires.push({ from, verb, targets, edgeTypeName, policyRef, config: [], span: from.span });
      }
      if (targets.length === 1 && (this.check("==>") || this.check("~>") || this.check("<->"))) {
        sources = [targets[0]!];
        continue;
      }
      break;
    }
  }

  private parsePortRef(): PortRef {
    const nodeTok = this.expect("ident");
    let port: string | undefined;
    if (this.check(".")) {
      this.advance();
      port = this.expect("ident").value;
    }
    return { node: nodeTok.value, port, span: nodeTok.span };
  }

  private parseEdgeVerb(): SemanticEdgeVerb {
    const t = this.peek();
    if (t.kind === "==>") { this.advance(); return "feeds"; }
    if (t.kind === ">>") {
      throw new ParseError(
        `Flow feed operator moved from '>>' to '==>' (e.g. 'a.out ==> b.in') so '>>' is reserved for bitwise right shift`,
        t.span,
      );
    }
    if (t.kind === "~>") { this.advance(); return "informs"; }
    if (t.kind === "<->") { this.advance(); return "exchanges"; }
    if (t.kind === "ident" && EDGE_VERBS.has(t.value as SemanticEdgeVerb)) {
      this.advance();
      return t.value as SemanticEdgeVerb;
    }
    throw new ParseError(
      `Expected flow edge verb (feeds, informs, triggers, gates, cancels, supervises, compensates, exchanges, ==>, ~>, <->), got '${t.value}'`,
      t.span,
    );
  }

  private parseRecordEntries(): Array<{ key: string; spread?: boolean; value: Expr }> {
    this.expect("{");
    const entries: Array<{ key: string; spread?: boolean; value: Expr }> = [];
    this.skipNewlines();
    while (!this.check("}") && !this.check("eof")) {
      if (this.check("...")) {
        this.advance();
        entries.push({ key: "...", spread: true, value: this.parseExpr() });
      } else if (this.check("string")) {
        const keyTok = this.advance();
        this.expect(":");
        entries.push({ key: keyTok.value, value: this.parseExpr() });
      } else {
        const keyTok = this.expect("ident");
        if (this.check(":")) {
          this.advance();
          entries.push({ key: keyTok.value, value: this.parseExpr() });
        } else {
          entries.push({ key: keyTok.value, value: { kind: "ident", name: keyTok.value, span: keyTok.span } });
        }
      }
      this.skipNewlines();
      if (this.check(",")) {
        this.advance();
        this.skipNewlines();
      } else {
        break;
      }
    }
    this.expect("}");
    return entries;
  }

  private parseTypeName(): string {
    if (this.check("(")) {
      this.advance();
      const elemTypes: string[] = [];
      this.skipNewlines();
      while (!this.check(")") && !this.check("eof")) {
        elemTypes.push(this.parseTypeName());
        this.skipNewlines();
        if (this.check(",")) {
          this.advance();
          this.skipNewlines();
        } else {
          break;
        }
      }
      this.expect(")");
      return elemTypes.length === 1 ? elemTypes[0]! : "list";
    }
    let prefix = "";
    if (this.isKeyword("soa")) {
      this.advance();
      prefix = "soa ";
    } else if (this.isKeyword("aos")) {
      this.advance();
      prefix = "aos ";
    }
    let name = this.expect("ident").value;
    while (this.check(".") && this.peek(1).kind === "ident") {
      this.advance();
      name += "." + this.expect("ident").value;
    }
    if (this.check("[") && this.peek(1).kind !== "]") {
      const inner = this.parseBracketArgsRaw();
      name += `[${inner}]`;
    }
    while (this.check("[") && this.peek(1).kind === "]") {
      this.advance();
      this.advance();
      name += "[]";
    }
    if (this.check("?")) {
      this.advance();
      name += "?";
    }
    return prefix + name;
  }

  private parseConstDecl(): ConstDecl {
    const span = this.expectKeyword("const").span;
    const name = this.expect("ident").value;
    let typeName: string | undefined;
    if (this.check(":")) {
      this.advance();
      typeName = this.parseTypeName();
    }
    this.expect("=");
    this.skipNewlines();
    const value = this.parseExpr();
    return { name, typeName, value, span };
  }

  private parseEnumDecl(): EnumDecl {
    const span = this.expectKeyword("enum").span;
    const name = this.expect("ident").value;
    const typeParams = this.parseGenericParams();
    if (typeParams) this.parsedGenericTypeNames.add(name);
    let backingType: string | undefined;
    if (this.check(":")) {
      this.advance();
      backingType = this.parseTypeName();
    }
    return this.withTypeParams(typeParams, () => {
      this.expect("{");
      const variants: Array<{
        name: string;
        value: number;
        fields?: Array<{ name: string; typeName: string; span?: Span }>;
        span?: Span;
      }> = [];
      let isPayloadEnum = false;
      let nextVal = 0;
      this.skipSeps();
      while (!this.check("}") && !this.check("eof")) {
        const vTok = this.expect("ident");
        const vName = vTok.value;
        let val = nextVal;
        let fields: Array<{ name: string; typeName: string; span?: Span }> | undefined;
        if (this.check("(")) {
          this.advance();
          this.skipNewlines();
          fields = [];
          let posIdx = 0;
          while (!this.check(")") && !this.check("eof")) {
            if (this.peek().kind === "ident" && this.peek(1).kind === ":") {
              const fTok = this.expect("ident");
              this.expect(":");
              const typeName = this.parseTypeName();
              fields.push({ name: fTok.value, typeName, span: fTok.span });
            } else {
              const fSpan = this.peek().span;
              const typeName = this.parseTypeName();
              fields.push({ name: `_${posIdx}`, typeName, span: fSpan });
            }
            posIdx++;
            this.skipNewlines();
            if (this.check(",")) {
              this.advance();
              this.skipNewlines();
            } else {
              break;
            }
          }
          this.expect(")");
          if (fields.length > 0) isPayloadEnum = true;
        }
        if (this.check("=")) {
          this.advance();
          const neg = this.check("-") ? (this.advance(), -1) : 1;
          val = neg * Number(this.expect("int").value);
        }
        variants.push({
          name: vName,
          value: val,
          ...(fields && fields.length > 0 ? { fields } : {}),
          span: vTok.span,
        });
        nextVal = val + 1;
        if (this.check(",")) this.advance();
        this.skipSeps();
      }
      this.expect("}");
      return {
        name,
        ...(typeParams ? { typeParams } : {}),
        backingType,
        variants,
        ...(isPayloadEnum ? { isPayloadEnum: true } : {}),
        span,
      };
    });
  }

  private parseBitsetDecl(): BitsetDecl {
    const span = this.expectKeyword("bitset").span;
    const name = this.expect("ident").value;
    let backingType: string | undefined;
    if (this.check(":")) {
      this.advance();
      backingType = this.parseTypeName();
    }
    this.expect("{");
    const flags: BitsetFlagDecl[] = [];
    let nextBit = 0;
    this.skipSeps();
    while (!this.check("}") && !this.check("eof")) {
      const fTok = this.expect("ident");
      let bit = nextBit;
      if (this.check("=")) {
        this.advance();
        bit = Number(this.expect("int").value);
      }
      flags.push({ name: fTok.value, bit, mask: 1 << bit, span: fTok.span });
      nextBit = bit + 1;
      if (this.check(",")) this.advance();
      this.skipSeps();
    }
    this.expect("}");
    let allMask = 0;
    for (const f of flags) allMask |= f.mask;
    return { name, backingType, flags, allMask, span };
  }

  private parseImplDecl(): ImplDecl {
    const span = this.advance().span; // 'impl'
    const protoTok = this.expect("ident");
    const protoName = protoTok.value;
    if (protoName !== "Display" && protoName !== "Encode" && protoName !== "Decode") {
      throw new ParseError(
        `Unknown protocol '${protoName}' in impl declaration (expected Display, Encode, or Decode)`,
        protoTok.span,
      );
    }
    this.expectKeyword("for");
    const targetType = this.expect("ident").value;
    this.skipNewlines();
    this.expect("{");
    const methods: FnDecl[] = [];
    this.skipNewlines();
    while (!this.check("}") && !this.check("eof")) {
      let methodDoc: string | undefined;
      if (this.check("doc")) {
        methodDoc = this.consumeDocComments();
        this.skipNewlines();
      }
      let isPure = false;
      if (this.peek().kind === "ident" && this.peek().value === "pure" && this.peek(1).kind === "ident" && this.peek(1).value === "fn") {
        this.advance();
        isPure = true;
      }
      const fn = this.parseFnDecl();
      fn.isPure = isPure;
      fn.doc = methodDoc;
      for (const p of fn.params) {
        if (p.name === "self" && !p.typeName) {
          p.typeName = targetType;
        }
      }
      methods.push(fn);
      this.skipNewlines();
    }
    this.expect("}");
    return {
      protocol: protoName as ImplProtocol,
      targetType,
      methods,
      span,
    };
  }

  private parseUnitInterfaceBlock(): UnitImplBlock & { traits: TraitDecl[]; contracts: ContractDecl[] } {
    const span = this.expectKeyword("interface").span;
    this.skipNewlines();
    this.expect("{");
    const block: UnitImplBlock & { traits: TraitDecl[]; contracts: ContractDecl[] } = {
      consts: [],
      vars: [],
      enums: [],
      bitsets: [],
      structs: [],
      impls: [],
      policies: [],
      traits: [],
      contracts: [],
      fns: [],
      span,
    };
    const collectDoc = (): string | undefined => {
      const lines: string[] = [];
      while (this.check("doc_comment")) {
        lines.push(this.advance().value);
        while (this.check("newline")) this.advance();
      }
      return lines.length > 0 ? lines.join("\n") : undefined;
    };
    this.skipSeps();
    let pendingDoc = collectDoc();
    while (!this.check("}") && !this.check("eof")) {
      if (this.check("doc_comment")) {
        const extra = collectDoc();
        pendingDoc = pendingDoc && extra ? `${pendingDoc}\n${extra}` : extra ?? pendingDoc;
        continue;
      }
      if (this.isKeyword("const") && this.peek(1).kind === "ident") {
        const d = this.parseConstDecl();
        d.doc = pendingDoc;
        pendingDoc = undefined;
        block.consts.push(d);
      } else if (this.isKeyword("enum") && this.peek(1).kind === "ident") {
        const d = this.parseEnumDecl();
        d.doc = pendingDoc;
        pendingDoc = undefined;
        block.enums.push(d);
      } else if (
        this.isKeyword("bitset") &&
        this.peek(1).kind === "ident" &&
        (this.peek(2).kind === "{" || this.peek(2).kind === ":")
      ) {
        const d = this.parseBitsetDecl();
        d.doc = pendingDoc;
        pendingDoc = undefined;
        block.bitsets.push(d);
      } else if (
        (this.isKeyword("struct") && (this.peek(1).kind === "ident" || this.peek(1).kind === "(")) ||
        (this.isKeyword("object") && this.peek(1).kind === "ident")
      ) {
        const d = this.parseStructDecl(true);
        d.doc = pendingDoc;
        pendingDoc = undefined;
        block.structs.push(d);
      } else if (
        this.peek().kind === "ident" &&
        this.peek().value === "impl" &&
        this.peek(1).kind === "ident" &&
        this.peek(2).kind === "ident" &&
        this.peek(2).value === "for"
      ) {
        const d = this.parseImplDecl();
        d.doc = pendingDoc;
        pendingDoc = undefined;
        block.impls.push(d);
      } else if (this.isKeyword("policy")) {
        const d = this.parsePolicyDecl();
        d.doc = pendingDoc;
        pendingDoc = undefined;
        block.policies.push(d);
      } else if (this.isKeyword("trait")) {
        const d = this.parseTraitDecl();
        d.doc = pendingDoc;
        pendingDoc = undefined;
        block.traits.push(d);
      } else if (this.isKeyword("contract")) {
        const d = this.parseContractDecl();
        d.doc = pendingDoc;
        pendingDoc = undefined;
        block.contracts.push(d);
      } else if (this.isKeyword("transient") && this.isKeyword("var", 1)) {
        const ds = this.parseVarDecls(false, true);
        if (ds[0]) ds[0].doc = pendingDoc;
        pendingDoc = undefined;
        block.vars!.push(...ds);
      } else if (this.isKeyword("var")) {
        const ds = this.parseVarDecls(false, false);
        if (ds[0]) ds[0].doc = pendingDoc;
        pendingDoc = undefined;
        block.vars!.push(...ds);
      } else if (this.isKeyword("pure") && this.isKeyword("fn", 1)) {
        const pureSpan = this.advance().span;
        const d = this.parseFnDecl(true, false, true);
        d.isPure = true;
        d.explicitPure = true;
        d.isUnitInterface = true;
        d.span = pureSpan;
        d.doc = pendingDoc;
        pendingDoc = undefined;
        block.fns.push(d);
      } else if (this.isKeyword("fn")) {
        const d = this.parseFnDecl(true, false, true);
        d.isUnitInterface = true;
        d.doc = pendingDoc;
        pendingDoc = undefined;
        block.fns.push(d);
      } else {
        throw new ParseError(
          `Unexpected declaration '${this.peek().value}' inside 'interface { ... }' block (expected fn, pure fn, struct, const, enum, bitset, policy, trait, contract, or impl Protocol for Type)`,
          this.peek().span,
        );
      }
      this.skipSeps();
    }
    this.expect("}");
    return block;
  }

  private parseUnitImplBlock(): UnitImplBlock {
    const span = this.expectKeyword("impl").span;
    this.skipNewlines();
    this.expect("{");
    const block: UnitImplBlock = {
      consts: [],
      enums: [],
      bitsets: [],
      structs: [],
      impls: [],
      policies: [],
      fns: [],
      span,
    };
    const collectDoc = (): string | undefined => {
      const lines: string[] = [];
      while (this.check("doc_comment")) {
        lines.push(this.advance().value);
        while (this.check("newline")) this.advance();
      }
      return lines.length > 0 ? lines.join("\n") : undefined;
    };
    this.skipSeps();
    let pendingDoc = collectDoc();
    while (!this.check("}") && !this.check("eof")) {
      if (this.check("doc_comment")) {
        const extra = collectDoc();
        pendingDoc = pendingDoc && extra ? `${pendingDoc}\n${extra}` : extra ?? pendingDoc;
        continue;
      }
      if (this.isKeyword("const") && this.peek(1).kind === "ident") {
        const d = this.parseConstDecl();
        d.doc = pendingDoc;
        pendingDoc = undefined;
        block.consts.push(d);
      } else if (this.isKeyword("enum") && this.peek(1).kind === "ident") {
        const d = this.parseEnumDecl();
        d.doc = pendingDoc;
        pendingDoc = undefined;
        block.enums.push(d);
      } else if (
        this.isKeyword("bitset") &&
        this.peek(1).kind === "ident" &&
        (this.peek(2).kind === "{" || this.peek(2).kind === ":")
      ) {
        const d = this.parseBitsetDecl();
        d.doc = pendingDoc;
        pendingDoc = undefined;
        block.bitsets.push(d);
      } else if (
        (this.isKeyword("struct") && (this.peek(1).kind === "ident" || this.peek(1).kind === "(")) ||
        (this.isKeyword("object") && this.peek(1).kind === "ident")
      ) {
        const d = this.parseStructDecl(false);
        d.doc = pendingDoc;
        pendingDoc = undefined;
        block.structs.push(d);
      } else if (
        this.peek().kind === "ident" &&
        this.peek().value === "impl" &&
        this.peek(1).kind === "ident" &&
        this.peek(2).kind === "ident" &&
        this.peek(2).value === "for"
      ) {
        const d = this.parseImplDecl();
        d.doc = pendingDoc;
        pendingDoc = undefined;
        block.impls.push(d);
      } else if (this.isKeyword("policy")) {
        const d = this.parsePolicyDecl();
        d.doc = pendingDoc;
        pendingDoc = undefined;
        block.policies.push(d);
      } else if (this.isKeyword("pure") && this.isKeyword("fn", 1)) {
        const pureSpan = this.advance().span;
        const d = this.parseFnDecl(false, true, false);
        d.isPure = true;
        d.explicitPure = true;
        d.span = pureSpan;
        d.doc = pendingDoc;
        pendingDoc = undefined;
        block.fns.push(d);
      } else if (this.isKeyword("fn")) {
        const d = this.parseFnDecl(false, true, false);
        d.doc = pendingDoc;
        pendingDoc = undefined;
        block.fns.push(d);
      } else {
        throw new ParseError(
          `Unexpected declaration '${this.peek().value}' inside 'impl { ... }' block (expected fn, pure fn, const, struct, enum, bitset, policy, or impl Protocol for Type)`,
          this.peek().span,
        );
      }
      this.skipSeps();
    }
    this.expect("}");
    return block;
  }

  private parseStructDecl(methodsMustBeBodyless = false): StructDecl {
    const isObject = this.isKeyword("object");
    const span = isObject ? this.expectKeyword("object").span : this.expectKeyword("struct").span;
    let cLayout: { packed?: boolean; align?: number } | undefined;
    if (!isObject && this.check("(")) {
      this.advance(); // '('
      this.skipNewlines();
      let sawC = false;
      let packed = false;
      let align: number | undefined;
      while (!this.check(")") && !this.check("eof")) {
        const opt = this.expect("ident");
        if (opt.value === "c") {
          sawC = true;
        } else if (opt.value === "packed") {
          packed = true;
        } else if (opt.value === "align") {
          this.expect(":");
          const aTok = this.expect("int");
          align = Number(aTok.value);
        } else {
          throw new ParseError(`Unknown struct layout option '${opt.value}'; expected 'c', 'packed', or 'align: N'`, opt.span);
        }
        this.skipNewlines();
        if (this.check(",")) {
          this.advance();
          this.skipNewlines();
        } else {
          break;
        }
      }
      this.expect(")");
      if (!sawC) {
        throw new ParseError("Parametric struct(...) requires 'c' layout option (e.g. 'struct(c)' or 'struct(c, packed)')", span);
      }
      cLayout = { ...(packed ? { packed: true } : {}), ...(align !== undefined ? { align } : {}) };
    }
    const name = this.expect("ident").value;
    const typeParams = this.parseGenericParams();
    if (typeParams) this.parsedGenericTypeNames.add(name);
    return this.withTypeParams(typeParams, () => {
      let parent: string | undefined;
      if (this.check("(")) {
        this.advance();
        this.skipNewlines();
        parent = this.parseTypeName();
        this.skipNewlines();
        this.expect(")");
      }
      this.expect("{");
      const fields: StructFieldDecl[] = [];
      const methods: FnDecl[] = [];
      const invariants: Expr[] = [];
      const collectDoc = (): string | undefined => {
        const lines: string[] = [];
        while (this.check("doc_comment")) {
          lines.push(this.advance().value);
          while (this.check("newline")) this.advance();
        }
        return lines.length > 0 ? lines.join("\n") : undefined;
      };
      this.skipSeps();
      let pendingDoc = collectDoc();
      while (!this.check("}") && !this.check("eof")) {
        if (this.check("doc_comment")) {
          const extra = collectDoc();
          pendingDoc = pendingDoc && extra ? `${pendingDoc}\n${extra}` : extra ?? pendingDoc;
          continue;
        }
        if (this.isKeyword("pure") && this.isKeyword("fn", 1)) {
          const pureSpan = this.advance().span;
          const m = this.parseFnDecl(true, false, methodsMustBeBodyless);
          m.isPure = true;
          m.explicitPure = true;
          m.span = pureSpan;
          m.doc = pendingDoc;
          pendingDoc = undefined;
          methods.push(m);
        } else if (this.isKeyword("fn") && this.peek(1).kind === "ident") {
          const m = this.parseFnDecl(true, false, methodsMustBeBodyless);
          m.doc = pendingDoc;
          pendingDoc = undefined;
          methods.push(m);
        } else if (this.isKeyword("invariant") && this.peek(1).kind !== ":") {
          pendingDoc = undefined;
          this.advance();
          invariants.push(this.parseExpr());
        } else {
          let visibility: FieldVisibility | undefined;
          if (this.isKeyword("readonly") && this.peek(1).kind === "ident" && this.peek(2).kind === ":") {
            this.advance();
            visibility = "readonly";
          } else if (this.isKeyword("private") && this.peek(1).kind === "ident" && this.peek(2).kind === ":") {
            this.advance();
            visibility = "private";
          }
          const fTok = this.expect("ident");
          this.expect(":");
          const typeName = this.parseTypeName();
          let defaultExpr: Expr | undefined;
          if (this.check("=")) {
            this.advance();
            defaultExpr = this.parseExpr();
          }
          fields.push({
            ...(pendingDoc ? { doc: pendingDoc } : {}),
            name: fTok.value,
            typeName,
            defaultExpr,
            ...(visibility ? { visibility } : {}),
            span: fTok.span,
          });
          pendingDoc = undefined;
        }
        if (this.check(",")) this.advance();
        this.skipSeps();
      }
      this.expect("}");
      return {
        name,
        ...(isObject ? { isObject: true } : {}),
        ...(typeParams ? { typeParams } : {}),
        ...(parent ? { parent } : {}),
        ...(cLayout ? { cLayout } : {}),
        fields,
        ...(methods.length > 0 ? { methods } : {}),
        ...(invariants.length > 0 ? { invariants } : {}),
        span,
      };
    });
  }

  private parseExternCDecls(blockDoc?: string): ExternFnDecl[] {
    const startSpan = this.expectKeyword("extern").span;
    const abiTok = this.expect("string");
    if (abiTok.value !== "C") {
      throw new ParseError(`Unsupported extern ABI '${abiTok.value}'; expected "C"`, abiTok.span);
    }
    let link: ExternLinkSpec | undefined;
    if (this.isKeyword("from")) {
      this.advance();
      if (this.check("string")) {
        link = { kind: "lib", name: this.advance().value };
      } else if (this.isKeyword("framework")) {
        this.advance();
        this.expect("(");
        const fw = this.expect("string").value;
        this.expect(")");
        link = { kind: "framework", name: fw };
      } else if (this.isKeyword("static")) {
        this.advance();
        this.expect("(");
        const st = this.expect("string").value;
        this.expect(")");
        link = { kind: "static", name: st };
      } else {
        const bad = this.peek();
        throw new ParseError(`Expected library string, framework("..."), or static("...") after 'extern "C" from', got '${bad.value}'`, bad.span);
      }
    }

    const parseOneExternFn = (doc?: string): ExternFnDecl => {
      const fnSpan = this.expectKeyword("fn").span;
      const name = this.expect("ident").value;
      const params: Param[] = [];
      let variadic = false;
      this.expect("(");
      this.skipNewlines();
      while (!this.check(")") && !this.check("eof")) {
        if (this.check("...")) {
          this.advance();
          variadic = true;
          this.skipNewlines();
          break;
        }
        let mutable = false;
        if (this.isKeyword("var") && this.peek(1).kind === "ident") {
          this.advance();
          mutable = true;
        }
        const pName = this.expect("ident").value;
        let typeName: string | undefined;
        if (this.check(":")) {
          this.advance();
          typeName = this.parseTypeName();
        }
        params.push({ name: pName, typeName, mutable: mutable || undefined });
        this.skipNewlines();
        if (this.check(",")) {
          this.advance();
          this.skipNewlines();
        } else {
          break;
        }
      }
      this.expect(")");
      let returnType: string | undefined;
      if (this.check(":")) {
        this.advance();
        returnType = this.parseTypeName();
      }
      let symbol = name;
      if (this.isKeyword("as")) {
        this.advance();
        symbol = this.expect("string").value;
      }
      return {
        ...(doc ? { doc } : {}),
        name,
        symbol,
        abi: "C",
        ...(link ? { link } : {}),
        params,
        ...(returnType ? { returnType } : {}),
        ...(variadic ? { variadic: true } : {}),
        span: fnSpan,
      };
    };

    this.skipNewlines();
    if (this.isKeyword("fn")) {
      return [parseOneExternFn(blockDoc)];
    }
    this.expect("{");
    const decls: ExternFnDecl[] = [];
    this.skipSeps();
    let pendingDoc: string | undefined;
    while (!this.check("}") && !this.check("eof")) {
      if (this.check("doc_comment")) {
        const txt = this.advance().value;
        pendingDoc = pendingDoc ? `${pendingDoc}\n${txt}` : txt;
        this.skipSeps();
        continue;
      }
      decls.push(parseOneExternFn(pendingDoc ?? blockDoc));
      pendingDoc = undefined;
      this.skipSeps();
    }
    this.expect("}");
    if (decls.length === 0) {
      throw new ParseError("Empty 'extern \"C\" { ... }' block", startSpan);
    }
    return decls;
  }

  private isTargetCondAhead(): boolean {
    // Look ahead from `if` until the opening `{` to see if `target` appears in the condition.
    for (let off = 1; off < 64; off++) {
      const tk = this.peek(off);
      if (tk.kind === "eof" || tk.kind === "{") return false;
      if (tk.kind === "ident" && tk.value === "target") return true;
    }
    return false;
  }

  private parseConditionalIfDecl(): ConditionalDeclBlock {
    const span = this.expectKeyword("if").span;
    const cond = this.parseCondExpr();
    this.expect("{");
    const thenProg = this.parseProgram(true);
    this.expect("}");
    this.skipNewlines();
    let elseProg: Program | undefined;
    if (this.isKeyword("else")) {
      this.advance();
      this.skipNewlines();
      if (this.isKeyword("if")) {
        const nested = this.parseConditionalIfDecl();
        elseProg = {
          uses: [], imports: [], consts: [], enums: [], bitsets: [], structs: [], impls: [],
          policies: [], traits: [], contracts: [], hasTraits: [], views: [],
          globalOnHandlers: [], globalTimers: [], fns: [], migrations: [], inputs: [],
          vars: [], secrets: [], frames: [], grammars: [], invariants: [],
          eventuallyProps: [], ensures: [], accepts: [], emits: [], states: [],
          machines: [], protocols: [], edges: [], flows: [], tests: [], topStmts: [],
          conditionalDecls: [nested],
        };
      } else {
        this.expect("{");
        elseProg = this.parseProgram(true);
        this.expect("}");
      }
    }
    return { kind: "if", cond, thenProg, ...(elseProg ? { elseProg } : {}), span };
  }

  private parseConditionalMatchDecl(): ConditionalDeclBlock {
    const span = this.expectKeyword("match").span;
    const subject = this.parseCondExpr();
    this.expect("{");
    const arms: Array<{ pattern: MatchPattern; prog: Program; span: Span }> = [];
    this.skipSeps();
    while (!this.check("}") && !this.check("eof")) {
      const armSpan = this.peek().span;
      const pattern = this.parseMatchPattern(true);
      this.expect("=>");
      this.skipNewlines();
      this.expect("{");
      const prog = this.parseProgram(true);
      this.expect("}");
      arms.push({ pattern, prog, span: armSpan });
      if (this.check(",")) this.advance();
      this.skipSeps();
    }
    this.expect("}");
    return { kind: "match", subject, arms, span };
  }

  private parseInputDecl(): InputDecl {
    const span = this.expectKeyword("input").span;
    const name = this.expect("ident").value;
    let typeName: string | undefined;
    if (this.check(":")) {
      this.advance();
      typeName = this.parseTypeName();
    }
    let defaultExpr: Expr | undefined;
    if (this.check("=")) {
      this.advance();
      defaultExpr = this.parseExpr();
    }
    return { name, typeName, defaultExpr, span };
  }

  private scanOptionalTypeAhead(off: number): { nextOff: number; hasType: boolean } {
    if (this.peek(off).kind !== ":") return { nextOff: off, hasType: false };
    let cur = off + 1;
    if (this.peek(cur).kind === "ident" && (this.peek(cur).value === "soa" || this.peek(cur).value === "aos") && this.peek(cur + 1).kind === "ident") {
      cur++;
    }
    if (this.peek(cur).kind !== "ident") return { nextOff: off, hasType: false };
    cur++;
    while (this.peek(cur).kind === "." && this.peek(cur + 1).kind === "ident") cur += 2;
    if (this.peek(cur).kind === "[" && this.peek(cur + 1).kind !== "]") {
      const closeOff = this.peekBracketCloseOffset(cur);
      if (closeOff > cur) cur = closeOff + 1;
    }
    while (this.peek(cur).kind === "[" && this.peek(cur + 1).kind === "]") cur += 2;
    if (this.peek(cur).kind === "?") cur++;
    return { nextOff: cur, hasType: true };
  }

  private isChainedAssignTargetAhead(): boolean {
    if (this.peek(0).kind !== "ident") return false;
    const { nextOff } = this.scanOptionalTypeAhead(1);
    return this.peek(nextOff).kind === "=";
  }

  private isTupleDestructAhead(): boolean {
    if (!this.check("(")) return false;
    let off = 1;
    let count = 0;
    while (this.peek(off).kind === "newline") off++;
    while (true) {
      if (this.peek(off).kind !== "ident") return false;
      off++;
      count++;
      if (this.peek(off).kind === ":") {
        off++;
        // skip type tokens until `,` or `)`
        let bDepth = 0;
        while (this.peek(off).kind !== "eof") {
          const k = this.peek(off).kind;
          if (k === "[") bDepth++;
          else if (k === "]") bDepth--;
          else if (bDepth === 0 && (k === "," || k === ")")) break;
          off++;
        }
      }
      while (this.peek(off).kind === "newline") off++;
      if (this.peek(off).kind === ",") {
        off++;
        while (this.peek(off).kind === "newline") off++;
        if (this.peek(off).kind === ")") break;
      } else {
        break;
      }
    }
    if (count < 2 || this.peek(off).kind !== ")") return false;
    off++;
    return this.peek(off).kind === "=";
  }

  private isMultiTargetStmtAhead(): boolean {
    if (this.peek(0).kind !== "ident") return false;
    let scan = this.scanOptionalTypeAhead(1);
    if (this.peek(scan.nextOff).kind !== ",") return false;
    let lastHasType = scan.hasType;
    let off = scan.nextOff;
    while (this.peek(off).kind === ",") {
      off++;
      if (this.peek(off).kind !== "ident") return false;
      scan = this.scanOptionalTypeAhead(off + 1);
      lastHasType = scan.hasType;
      off = scan.nextOff;
    }
    const endKind = this.peek(off).kind;
    if (endKind === "=") return true;
    if (lastHasType && (endKind === "newline" || endKind === ";" || endKind === "}" || endKind === "eof")) {
      return true;
    }
    return false;
  }

  private propagateTrailingTypes(targets: Array<{ name: string; typeName?: string; span: Span }>): void {
    for (let i = targets.length - 2; i >= 0; i--) {
      if (!targets[i]!.typeName && targets[i + 1]!.typeName) {
        targets[i]!.typeName = targets[i + 1]!.typeName;
      }
    }
  }

  private defaultZeroExpr(typeName: string | undefined, span: Span): Expr | null {
    if (!typeName) return null;
    switch (typeName.trim()) {
      case "int":
      case "i8":
      case "u8":
      case "i16":
      case "u16":
      case "i32":
      case "u32":
      case "i64":
      case "u64":
      case "num":
        return { kind: "int", value: 0, span };
      case "float":
      case "f32":
      case "f64":
        return { kind: "float", value: 0, span };
      case "str":
        return { kind: "string", parts: [{ kind: "text", value: "" }], span };
      case "bool":
        return { kind: "bool", value: false, span };
      case "list":
        return { kind: "list", items: [], span };
      case "record":
        return { kind: "record", entries: [], span };
      default:
        return null;
    }
  }

  private isPureLiteralInit(e: Expr): boolean {
    if (e.kind === "int" || e.kind === "float" || e.kind === "bool" || e.kind === "null") return true;
    if (e.kind === "string") return e.parts.every((p) => p.kind === "text");
    if (e.kind === "list") return e.items.length === 0;
    if (e.kind === "record") return e.entries.length === 0;
    if (e.kind === "unary" && (e.op === "-" || e.op === "+")) {
      return e.expr.kind === "int" || e.expr.kind === "float";
    }
    return false;
  }

  private exprRefsAnyIdent(node: unknown, names: Set<string>): boolean {
    if (!node || typeof node !== "object") return false;
    if (Array.isArray(node)) {
      for (const item of node) {
        if (this.exprRefsAnyIdent(item, names)) return true;
      }
      return false;
    }
    const obj = node as Record<string, unknown>;
    if (obj.kind === "ident" && typeof obj.name === "string" && names.has(obj.name)) {
      return true;
    }
    for (const [k, v] of Object.entries(obj)) {
      if (k === "span" || k === "kind" || k === "prop" || k === "key") continue;
      if (typeof v === "object" && v !== null && this.exprRefsAnyIdent(v, names)) return true;
    }
    return false;
  }

  private parseVarDecls(sealed: boolean, transient = false): VarDecl[] {
    const span = sealed
      ? this.expectKeyword("sealed").span
      : transient
        ? this.expectKeyword("transient").span
        : this.peek().span;
    this.expectKeyword("var");

    const targets: Array<{ name: string; typeName?: string; span: Span }> = [];
    const firstTok = this.expect("ident");
    let firstType: string | undefined;
    if (this.check(":")) {
      this.advance();
      firstType = this.parseTypeName();
    }
    targets.push({ name: firstTok.value, typeName: firstType, span: firstTok.span });

    // Parallel / comma-separated declarations: `var a, b, c = 1, 2, 3` or `var a, b, c: int`
    if (this.check(",")) {
      while (this.check(",")) {
        this.advance();
        const nt = this.expect("ident");
        let tn: string | undefined;
        if (this.check(":")) {
          this.advance();
          tn = this.parseTypeName();
        }
        targets.push({ name: nt.value, typeName: tn, span: nt.span });
      }
      this.propagateTrailingTypes(targets);

      if (this.check("=")) {
        this.advance();
        const rhs: Expr[] = [this.parseExpr()];
        while (this.check(",")) {
          this.advance();
          rhs.push(this.parseExpr());
        }
        if (rhs.length !== targets.length) {
          if (rhs.length === 1) {
            const chainHint = targets.map((tg) => tg.name).join(" = ");
            throw new ParseError(
              `Multi-variable declaration expects ${targets.length} values (got 1). For broadcast initialization, use chained '=': var ${chainHint} = <value>`,
              span,
            );
          }
          throw new ParseError(
            `Multi-variable declaration expects ${targets.length} values, got ${rhs.length}`,
            span,
          );
        }
        return targets.map((tg, i) => ({
          name: tg.name,
          typeName: tg.typeName,
          sealed,
          ...(transient ? { transient: true } : {}),
          init: rhs[i]!,
          span: i === 0 ? span : tg.span,
        }));
      }

      // Zero-value typed declaration: `var totalReqs, totalH2, totalH1: int`
      return targets.map((tg, i) => {
        const zero = this.defaultZeroExpr(tg.typeName, tg.span);
        if (!zero) {
          throw new ParseError(
            tg.typeName
              ? `Type '${tg.typeName}' has no implicit zero default; provide an explicit '= <value>' initializer`
              : `Expected '=' initializer or typed zero-default declaration (e.g. 'var ${targets.map((x) => x.name).join(", ")}: int')`,
            tg.span,
          );
        }
        return {
          name: tg.name,
          typeName: tg.typeName,
          sealed,
          ...(transient ? { transient: true } : {}),
          init: zero,
          span: i === 0 ? span : tg.span,
        };
      });
    }

    // Single zero-value typed declaration: `var count: int`
    if (!this.check("=")) {
      const zero = this.defaultZeroExpr(firstType, firstTok.span);
      if (zero) {
        return [{
          name: firstTok.value,
          typeName: firstType,
          sealed,
          ...(transient ? { transient: true } : {}),
          init: zero,
          span,
        }];
      }
      this.expect("=");
    }

    this.expect("=");

    // Chained broadcast declaration: `var a = b = c = 0`
    while (this.isChainedAssignTargetAhead()) {
      const nt = this.expect("ident");
      let tn: string | undefined;
      if (this.check(":")) {
        this.advance();
        tn = this.parseTypeName();
      }
      this.expect("=");
      targets.push({ name: nt.value, typeName: tn, span: nt.span });
    }
    this.propagateTrailingTypes(targets);
    const init = this.parseExpr();

    if (targets.length === 1) {
      return [{
        name: targets[0]!.name,
        typeName: targets[0]!.typeName,
        sealed,
        ...(transient ? { transient: true } : {}),
        init,
        span,
      }];
    }

    const pure = this.isPureLiteralInit(init);
    return targets.map((tg, i) => ({
      name: tg.name,
      typeName: tg.typeName,
      sealed,
      ...(transient ? { transient: true } : {}),
      init: i === 0 || pure ? init : { kind: "ident", name: targets[0]!.name, span: tg.span },
      span: i === 0 ? span : tg.span,
    }));
  }

  private parseParamList(): Param[] {
    const params: Param[] = [];
    this.expect("(");
    this.skipNewlines();
    while (!this.check(")") && !this.check("eof")) {
      let mutable = false;
      if (this.isKeyword("var") && this.peek(1).kind === "ident") {
        this.advance();
        mutable = true;
      }
      const name = this.expect("ident").value;
      let typeName: string | undefined;
      if (this.check(":")) {
        this.advance();
        typeName = this.parseTypeName();
      }
      let defaultExpr: Expr | undefined;
      if (this.check("=")) {
        this.advance();
        defaultExpr = this.parseExpr();
      }
      params.push({ name, typeName, mutable: mutable || undefined, defaultExpr });
      this.skipNewlines();
      if (this.check(",")) {
        this.advance();
        this.skipNewlines();
      } else {
        break;
      }
    }
    this.expect(")");
    return params;
  }

  private isConcurrentRegionAhead(): boolean {
    if (!(this.isKeyword("parallel") || this.isKeyword("race"))) return false;
    if (this.peek(1).kind !== "{") return false;
    let off = 2;
    while (this.peek(off).kind === "newline" || this.peek(off).kind === ";") off++;
    const first = this.peek(off);
    if (first.kind !== "ident") return false;
    const second = this.peek(off + 1);
    if (second.kind === "{") return true; // inline region `kyc { state ... }`
    if (second.kind === "=" && this.peek(off + 2).kind === "{") {
      let inner = off + 3;
      while (this.peek(inner).kind === "newline" || this.peek(inner).kind === ";") inner++;
      const t = this.peek(inner);
      if (
        t.kind === "ident" &&
        (t.value === "state" || t.value === "final" || t.value === "var" || t.value === "on" || t.value === "entry" || t.value === "exit")
      ) {
        return true; // inline region `kyc = { state ... }`
      }
    }
    if (second.kind === "=" && this.peek(off + 2).kind === "ident" && this.peek(off + 2).value === "run") {
      return true; // `sec = run SecurityScan(...)`
    }
    return false;
  }

  private parseConcurrentRegionDecl(): ConcurrentRegionDecl {
    const modeTok = this.advance();
    const mode = modeTok.value as "parallel" | "race";
    const span = modeTok.span;
    this.expect("{");
    this.skipSeps();
    const branches: ParallelBranchDecl[] = [];
    while (!this.check("}") && !this.check("eof")) {
      const bTok = this.expect("ident");
      const bSpan = bTok.span;
      if (this.check("{") || (this.check("=") && this.peek(1).kind === "{")) {
        if (this.check("=")) this.advance();
        this.advance();
        const inlineProgram = this.parseProgram(true);
        this.expect("}");
        branches.push({
          name: bTok.value,
          args: [],
          namedArgs: [],
          inlineProgram,
          span: bSpan,
        });
      } else {
        this.expect("=");
        this.expectKeyword("run");
        const machine = this.expect("ident").value;
        const args: Expr[] = [];
        const namedArgs: Array<{ name: string; value: Expr }> = [];
        if (this.check("(")) {
          this.parseCallArgs(args, namedArgs);
        }
        branches.push({
          name: bTok.value,
          machine,
          args,
          namedArgs,
          span: bSpan,
        });
      }
      if (this.check(",")) this.advance();
      this.skipSeps();
    }
    this.expect("}");

    const handlers: OnHandler[] = [];
    const timers: TimerHandler[] = [];
    if (this.check("{")) {
      this.advance();
      this.skipSeps();
      while (!this.check("}") && !this.check("eof")) {
        if (this.isKeyword("on")) {
          handlers.push(...this.parseOnHandlers());
        } else if (this.isKeyword("after") || this.isKeyword("every")) {
          timers.push(this.parseTimerHandler());
        } else {
          throw new ParseError(
            `Expected 'on', 'after', or 'every' inside '${mode}' handler block, got '${this.peek().value}'`,
            this.peek().span,
          );
        }
        this.skipSeps();
      }
      this.expect("}");
    }
    return { mode, branches, handlers, timers, span };
  }

  private parseStateDecl(isFinal: boolean, isInitial = false): StateDecl {
    let span = this.peek().span;
    if (isInitial) {
      span = this.expectKeyword("initial").span;
    }
    if (isFinal) {
      const fSpan = this.expectKeyword("final").span;
      if (!isInitial) span = fSpan;
    }
    this.expectKeyword("state");
    const name = this.expect("ident").value;
    const params = this.check("(") ? this.parseParamList() : [];
    let underContexts: PolicyRef[] | undefined;
    if (this.isKeyword("under")) {
      underContexts = this.parsePolicyRefList();
    }

    const state: StateDecl = {
      name,
      isFinal,
      ...(isInitial ? { isInitial: true } : {}),
      params,
      underContexts,
      vars: [],
      entry: [],
      exit: [],
      body: [],
      onHandlers: [],
      timers: [],
      span,
    };

    if (!this.check("{")) return state;

    this.expect("{");
    this.skipSeps();
    while (!this.check("}") && !this.check("eof")) {
      // Allow `///` doc comments inside state bodies (Issue #39)
      if (this.check("doc_comment")) {
        this.advance();
        this.skipSeps();
        continue;
      }
      if (this.isKeyword("entry") && this.peek(1).kind === "{") {
        this.advance();
        state.entry.push(...this.parseBlock());
      } else if (this.isKeyword("exit") && this.peek(1).kind === "{") {
        this.advance();
        state.exit.push(...this.parseBlock());
      } else if (this.isKeyword("sealed") && this.isKeyword("var", 1)) {
        state.vars.push(...this.parseVarDecls(true, false));
      } else if (this.isKeyword("transient") && this.isKeyword("var", 1)) {
        state.vars.push(...this.parseVarDecls(false, true));
      } else if (this.isKeyword("var")) {
        state.vars.push(...this.parseVarDecls(false, false));
      } else if (this.isKeyword("invariant")) {
        this.advance();
        (state.invariants ??= []).push(this.parseExpr());
      } else if (this.isKeyword("initial") && this.isKeyword("state", 1)) {
        (state.children ??= []).push(this.parseStateDecl(false, true));
      } else if (this.isKeyword("final") && this.isKeyword("state", 1)) {
        (state.children ??= []).push(this.parseStateDecl(true, false));
      } else if (this.isKeyword("state") && this.peek(1).kind === "ident") {
        (state.children ??= []).push(this.parseStateDecl(false, false));
      } else if (this.isKeyword("history") && (this.isTransitionAhead(1) || this.peek(1).kind === "{")) {
        this.advance();
        if (this.check("{")) state.historyDefaultAction = this.parseBlock();
        state.historyDefault = this.parseTransitionTarget();
      } else if (this.isKeyword("deepHistory") && (this.isTransitionAhead(1) || this.peek(1).kind === "{")) {
        this.advance();
        if (this.check("{")) state.deepHistoryDefaultAction = this.parseBlock();
        state.deepHistoryDefault = this.parseTransitionTarget();
      } else if (this.isKeyword("always") && (this.isKeyword("when", 1) || this.peek(1).kind === "{" || this.isTransitionAhead(1))) {
        (state.alwaysHandlers ??= []).push(this.parseAlwaysHandler());
      } else if (this.isKeyword("run") && this.peek(1).kind === "ident") {
        state.childRun = this.parseChildRunDecl();
      } else if (this.isConcurrentRegionAhead()) {
        state.concurrentRegion = this.parseConcurrentRegionDecl();
      } else if (this.isKeyword("priority") && this.peek(1).kind === "{") {
        this.advance();
        this.expect("{");
        this.skipSeps();
        let rank = 0;
        while (!this.check("}") && !this.check("eof")) {
          if (this.check("doc_comment")) {
            this.advance();
            this.skipSeps();
            continue;
          }
          if (this.isKeyword("on")) {
            const hs = this.parseOnHandlers();
            for (const h of hs) {
              h.priorityOrder = rank++;
              state.onHandlers.push(h);
            }
          } else if (this.isKeyword("after") || this.isKeyword("every")) {
            const tm = this.parseTimerHandler();
            tm.priorityOrder = rank++;
            state.timers.push(tm);
          } else {
            throw new ParseError(
              `Unexpected token '${this.peek().value}' inside 'priority { ... }' block (expected 'on', 'after', or 'every')`,
              this.peek().span,
            );
          }
          this.skipSeps();
        }
        this.expect("}");
      } else if (this.isKeyword("on")) {
        state.onHandlers.push(...this.parseOnHandlers());
      } else if (this.isKeyword("after") || this.isKeyword("every")) {
        state.timers.push(this.parseTimerHandler());
      } else {
        state.body.push(...this.parseStmts());
      }
      this.skipSeps();
    }
    this.expect("}");
    return state;
  }

  private isTransitionAhead(offset = 0): boolean {
    const t = this.peek(offset);
    if (t.kind === "->") return true;
    return t.kind === "ident" && t.value === "internal" && this.peek(offset + 1).kind === "->";
  }

  private parseAlwaysHandler(): AlwaysHandler {
    const span = this.expectKeyword("always").span;
    let guard: Expr | undefined;
    if (this.isKeyword("when")) {
      this.advance();
      guard = this.parseCondExpr();
    }
    let action: Stmt[] = [];
    let target: TransitionTarget | undefined;
    if (this.check("{")) {
      action = this.parseBlock();
      if (this.isTransitionAhead()) target = this.parseTransitionTarget();
    } else if (this.isTransitionAhead()) {
      target = this.parseTransitionTarget();
      if (this.check("{")) action = this.parseBlock();
    }
    if (!target) {
      throw new ParseError("Expected '-> <state>' in 'always' transition", this.peek().span);
    }
    return { guard, action, target, span };
  }

  private parseChildRunDecl(): ChildRunDecl {
    const span = this.expectKeyword("run").span;
    const machine = this.expect("ident").value;
    const args: Expr[] = [];
    const namedArgs: Array<{ name: string; value: Expr }> = [];
    if (this.check("(")) {
      this.parseCallArgs(args, namedArgs);
    }
    const handlers: OnHandler[] = [];
    if (this.check("{")) {
      this.advance();
      this.skipSeps();
      while (!this.check("}") && !this.check("eof")) {
        handlers.push(...this.parseOnHandlers());
        this.skipSeps();
      }
      this.expect("}");
    }
    return { machine, args, namedArgs, handlers, span };
  }

  private parseEventNamePattern(): string {
    if (this.check("*")) {
      this.advance();
      return "*";
    }
    const first = this.expect("ident").value;
    if (first === "_" && !this.check(".")) return "*";
    let name = first;
    while (this.check(".")) {
      if (this.peek(1).kind === "*") {
        this.advance();
        this.advance();
        name += ".*";
        break;
      }
      if (this.peek(1).kind === "ident") {
        this.advance();
        name += "." + this.expect("ident").value;
      } else {
        break;
      }
    }
    return name;
  }

  private parseOnHandlers(): OnHandler[] {
    const span = this.expectKeyword("on").span;
    const events: string[] = [this.parseEventNamePattern()];
    while (this.check(",")) {
      this.advance();
      this.skipNewlines();
      events.push(this.parseEventNamePattern());
    }
    const params: string[] = [];
    const paramTypes: Array<string | undefined> = [];
    if (this.check("(")) {
      this.advance();
      this.skipNewlines();
      while (!this.check(")") && !this.check("eof")) {
        params.push(this.expect("ident").value);
        let tName: string | undefined;
        if (this.check(":")) {
          this.advance();
          tName = this.expect("ident").value;
        }
        paramTypes.push(tName);
        this.skipNewlines();
        if (this.check(",")) {
          this.advance();
          this.skipNewlines();
        } else {
          break;
        }
      }
      this.expect(")");
    }

    let guard: Expr | undefined;
    if (this.isKeyword("when")) {
      this.advance();
      guard = this.parseCondExpr();
    }

    let underContexts: PolicyRef[] | undefined;
    if (this.isKeyword("under")) {
      underContexts = this.parsePolicyRefList();
    }

    let action: Stmt[] = [];
    let target: TransitionTarget | undefined;

    if (this.check("{")) {
      action = this.parseBlock();
      if (this.isTransitionAhead()) target = this.parseTransitionTarget();
    } else if (this.isTransitionAhead()) {
      target = this.parseTransitionTarget();
      if (this.check("{")) action = this.parseBlock();
    } else {
      throw new ParseError("Expected '{' or '->' in 'on' handler", this.peek().span);
    }

    return events.map((event) => ({
      event,
      params,
      ...(paramTypes.some(Boolean) ? { paramTypes } : {}),
      guard,
      underContexts,
      action,
      target,
      span,
    }));
  }

  private parseTimerHandler(): TimerHandler {
    const tok = this.advance();
    const kind = tok.value as "after" | "every";
    const durTok = this.expect("duration");
    const durationMs = parseDurationMs(durTok.value);

    let guard: Expr | undefined;
    if (this.isKeyword("when")) {
      this.advance();
      guard = this.parseCondExpr();
    }

    let action: Stmt[] = [];
    let target: TransitionTarget | undefined;
    if (this.check("{")) {
      action = this.parseBlock();
      if (this.isTransitionAhead()) target = this.parseTransitionTarget();
    } else if (this.isTransitionAhead()) {
      target = this.parseTransitionTarget();
      if (this.check("{")) action = this.parseBlock();
    } else {
      throw new ParseError(`Expected '{' or '->' in '${kind}' handler`, this.peek().span);
    }

    return { kind, durationMs, durationRaw: durTok.value, guard, action, target, span: tok.span };
  }

  private parseTransitionTarget(): TransitionTarget {
    let internal = false;
    let span = this.peek().span;
    if (this.isKeyword("internal") && this.peek(1).kind === "->") {
      internal = true;
      this.advance();
    }
    const arrowSpan = this.expect("->").span;
    if (!internal) span = arrowSpan;
    let state = this.expect("ident").value;
    while (this.check(".") && this.peek(1).kind === "ident") {
      this.advance();
      state += "." + this.expect("ident").value;
    }
    const args: Expr[] = [];
    if (this.check("(")) {
      this.advance();
      this.skipNewlines();
      while (!this.check(")") && !this.check("eof")) {
        args.push(this.parseExpr());
        this.skipNewlines();
        if (this.check(",")) {
          this.advance();
          this.skipNewlines();
        } else {
          break;
        }
      }
      this.expect(")");
    }
    return { state, args, ...(internal ? { internal: true } : {}), span };
  }

  private parseRepeatStmt(): Stmt {
    const span = this.expectKeyword("repeat").span;
    // Bounded terminating loop: `repeat until <cond> limit <max> { ... }`
    if (this.isKeyword("until")) {
      this.advance();
      const cond = this.parseExpr();
      this.expectKeyword("limit");
      const maxExpr = this.parseExpr();
      const body = this.parseBlock();
      const guardBreak: Stmt = {
        kind: "if",
        cond,
        thenBranch: [{ kind: "break", span }],
        elseBranch: [],
        span,
      };
      return {
        kind: "for",
        iterVar: "__ru",
        iterable: {
          kind: "range",
          start: { kind: "int", value: 0, span },
          end: maxExpr,
          inclusive: false,
          span,
        },
        body: [guardBreak, ...body],
        span,
      };
    }
    const body = this.parseBlock();

    let fallback: TransitionTarget | undefined;
    let fallbackBlock: Stmt[] | undefined;

    let off = 0;
    while (this.peek(off).kind === "newline") off++;
    if (this.peek(off).kind === "ident" && this.peek(off).value === "else") {
      this.skipNewlines();
      this.advance();
      if (this.check("->")) {
        fallback = this.parseTransitionTarget();
      } else {
        fallbackBlock = this.parseBlock();
      }
    }

    return {
      kind: "repeat",
      body,
      fallback,
      fallbackBlock,
      span,
    };
  }

  private parseBlock(): Stmt[] {
    this.expect("{");
    const stmts: Stmt[] = [];
    this.skipSeps();
    while (!this.check("}") && !this.check("eof")) {
      stmts.push(...this.parseStmts());
      this.skipSeps();
    }
    this.expect("}");
    return stmts;
  }

  private parseRetryStmt(): Stmt {
    const span = this.expectKeyword("retry").span;
    const positionalArgs: Expr[] = [];
    const inlinePolicyArgs: PolicyArg[] = [];

    if (this.check("(")) {
      this.advance();
      this.skipNewlines();
      while (!this.check(")") && !this.check("eof")) {
        if (this.check("ident") && this.peek(1).kind === ":") {
          const key = this.advance().value;
          this.expect(":");
          const { value, raw } = this.parsePolicyArgValue();
          inlinePolicyArgs.push({ key, value, raw });
        } else {
          positionalArgs.push(this.parseExpr());
        }
        this.skipNewlines();
        if (this.check(",")) {
          this.advance();
          this.skipNewlines();
        } else {
          break;
        }
      }
      this.expect(")");
    }

    let policyRef: PolicyRef | undefined;
    let inheritRetry = false;
    if (this.isKeyword("under")) {
      this.advance();
      policyRef = this.parsePolicyRef();
      if (inlinePolicyArgs.length > 0) {
        policyRef = { ...policyRef, args: [...policyRef.args, ...inlinePolicyArgs] };
      }
    } else if (inlinePolicyArgs.length > 0) {
      policyRef = { name: "retry", args: inlinePolicyArgs, span };
      inheritRetry = true; // allow partial override of enclosing `under <retryPolicy>`!
    } else {
      inheritRetry = true;
    }

    let fallback: TransitionTarget | undefined;
    let fallbackBlock: Stmt[] | undefined;
    if (this.check("->")) {
      fallback = this.parseTransitionTarget();
    } else if (this.isKeyword("else")) {
      this.advance();
      if (this.check("->")) {
        fallback = this.parseTransitionTarget();
      } else {
        fallbackBlock = this.parseBlock();
      }
    }

    return {
      kind: "repeat",
      args: positionalArgs.length > 0 ? positionalArgs : undefined,
      policyRef,
      inheritRetry,
      fallback,
      fallbackBlock,
      span,
    };
  }

  private parseStmts(): Stmt[] {
    const t = this.peek();

    if (this.isKeyword("sealed") && this.isKeyword("var", 1)) {
      return this.parseVarDecls(true, false).map((decl) => ({ kind: "var", decl, span: decl.span }));
    }

    if (this.isKeyword("transient") && this.isKeyword("var", 1)) {
      return this.parseVarDecls(false, true).map((decl) => ({ kind: "var", decl, span: decl.span }));
    }

    if (this.isKeyword("var")) {
      return this.parseVarDecls(false, false).map((decl) => ({ kind: "var", decl, span: decl.span }));
    }

    // Tuple destructuring assignment: `(lo, hi) = priceRange(prices)` or `(lo, _) = ...`
    if (this.check("(") && this.isTupleDestructAhead()) {
      const tSpan = this.advance().span;
      const targets: Array<{ name: string; typeName?: string; span: Span }> = [];
      this.skipNewlines();
      while (!this.check(")") && !this.check("eof")) {
        const nt = this.expect("ident");
        let tn: string | undefined;
        if (this.check(":")) {
          this.advance();
          tn = this.parseTypeName();
        }
        targets.push({ name: nt.value, typeName: tn, span: nt.span });
        this.skipNewlines();
        if (this.check(",")) {
          this.advance();
          this.skipNewlines();
        } else {
          break;
        }
      }
      this.expect(")");
      this.expect("=");
      const rhs = this.parseExpr();
      const tmpName = `__tup_${tSpan.line}_${tSpan.col}_${tSpan.offset ?? 0}`;
      const outStmts: Stmt[] = [
        { kind: "assign", name: tmpName, op: "=", value: rhs, span: tSpan },
      ];
      for (let i = 0; i < targets.length; i++) {
        const tgt = targets[i]!;
        if (tgt.name === "_") continue;
        outStmts.push({
          kind: "assign",
          name: tgt.name,
          ...(tgt.typeName ? { typeName: tgt.typeName } : {}),
          op: "=",
          value: {
            kind: "index",
            object: { kind: "ident", name: tmpName, span: tgt.span },
            index: { kind: "int", value: i, span: tgt.span },
            span: tgt.span,
          },
          span: tgt.span,
        });
      }
      return outStmts;
    }

    // Parallel assignment (`a, b, c = 1, 2, 3`, `a, b = b, a`) or multi zero-value typed local (`code, first, idx: int`)
    if (this.isMultiTargetStmtAhead()) {
      const targets: Array<{ name: string; typeName?: string; span: Span }> = [];
      const firstTok = this.expect("ident");
      let firstType: string | undefined;
      if (this.check(":")) {
        this.advance();
        firstType = this.parseTypeName();
      }
      targets.push({ name: firstTok.value, typeName: firstType, span: firstTok.span });
      while (this.check(",")) {
        this.advance();
        const nt = this.expect("ident");
        let tn: string | undefined;
        if (this.check(":")) {
          this.advance();
          tn = this.parseTypeName();
        }
        targets.push({ name: nt.value, typeName: tn, span: nt.span });
      }
      this.propagateTrailingTypes(targets);

      if (this.check("=")) {
        this.advance();
        const rhs: Expr[] = [this.parseExpr()];
        while (this.check(",")) {
          // Stop if `,` separates single-line match arms (e.g. `, <pat> =>`) once we have enough values
          if (rhs.length >= targets.length && this.peek(2).kind === "=>") break;
          this.advance();
          rhs.push(this.parseExpr());
        }
        if (rhs.length !== targets.length) {
          if (rhs.length === 1) {
            const chainHint = targets.map((tg) => tg.name).join(" = ");
            throw new ParseError(
              `Parallel assignment expects ${targets.length} values (got 1). For broadcast assignment, use chained '=': ${chainHint} = <value>`,
              t.span,
            );
          }
          throw new ParseError(
            `Parallel assignment expects ${targets.length} values, got ${rhs.length}`,
            t.span,
          );
        }
        const lhsNames = new Set(targets.map((tg) => tg.name));
        const needsTemps = rhs.some((e) => this.exprRefsAnyIdent(e, lhsNames));
        if (!needsTemps) {
          return targets.map((tg, i) => ({
            kind: "assign",
            name: tg.name,
            ...(tg.typeName ? { typeName: tg.typeName } : {}),
            op: "=" as const,
            value: rhs[i]!,
            span: tg.span,
          }));
        }
        const stmts: Stmt[] = [];
        const tmpNames: string[] = [];
        for (let i = 0; i < targets.length; i++) {
          const tmp = `__par_${this.multiTempSeq++}`;
          tmpNames.push(tmp);
          stmts.push({ kind: "assign", name: tmp, op: "=", value: rhs[i]!, span: targets[i]!.span });
        }
        for (let i = 0; i < targets.length; i++) {
          const tg = targets[i]!;
          stmts.push({
            kind: "assign",
            name: tg.name,
            ...(tg.typeName ? { typeName: tg.typeName } : {}),
            op: "=",
            value: { kind: "ident", name: tmpNames[i]!, span: tg.span },
            span: tg.span,
          });
        }
        return stmts;
      }

      // Multi zero-value typed local declaration: `code, first, idx, clen: int`
      return targets.map((tg) => {
        const zero = this.defaultZeroExpr(tg.typeName, tg.span);
        if (!zero) {
          throw new ParseError(
            `Type '${tg.typeName ?? ""}' has no implicit zero default; provide an explicit '= <value>' initializer`,
            tg.span,
          );
        }
        return {
          kind: "assign",
          name: tg.name,
          typeName: tg.typeName,
          op: "=" as const,
          value: zero,
          span: tg.span,
        };
      });
    }

    // Chained broadcast assignment: `code = first = idx = clen = 0` (also handles single `x[: T] = expr`)
    if (this.isChainedAssignTargetAhead()) {
      const targets: Array<{ name: string; typeName?: string; span: Span }> = [];
      while (this.isChainedAssignTargetAhead()) {
        const nt = this.expect("ident");
        let tn: string | undefined;
        if (this.check(":")) {
          this.advance();
          tn = this.parseTypeName();
        }
        this.expect("=");
        targets.push({ name: nt.value, typeName: tn, span: nt.span });
      }
      this.propagateTrailingTypes(targets);
      const value = this.parseExpr();

      if (targets.length === 1) {
        const tg = targets[0]!;
        return [{
          kind: "assign",
          name: tg.name,
          ...(tg.typeName ? { typeName: tg.typeName } : {}),
          op: "=",
          value,
          span: tg.span,
        }];
      }

      if (this.isPureLiteralInit(value)) {
        return targets.map((tg) => ({
          kind: "assign",
          name: tg.name,
          ...(tg.typeName ? { typeName: tg.typeName } : {}),
          op: "=" as const,
          value,
          span: tg.span,
        }));
      }
      const tmp = `__chain_${this.multiTempSeq++}`;
      const stmts: Stmt[] = [{ kind: "assign", name: tmp, op: "=", value, span: t.span }];
      for (const tg of targets) {
        stmts.push({
          kind: "assign",
          name: tg.name,
          ...(tg.typeName ? { typeName: tg.typeName } : {}),
          op: "=",
          value: { kind: "ident", name: tmp, span: tg.span },
          span: tg.span,
        });
      }
      return stmts;
    }

    return [this.parseStmt()];
  }

  private parseStmt(): Stmt {
    const t = this.peek();

    if (this.isTransitionAhead()) {
      const target = this.parseTransitionTarget();
      return { kind: "transition", target, span: t.span };
    }

    if (this.isKeyword("raise") && this.peek(1).kind === "ident") {
      this.advance();
      let event = this.expect("ident").value;
      while (this.check(".") && this.peek(1).kind === "ident") {
        this.advance();
        event += "." + this.expect("ident").value;
      }
      const args: Expr[] = [];
      if (this.check("(")) {
        this.advance();
        this.skipNewlines();
        while (!this.check(")") && !this.check("eof")) {
          args.push(this.parseExpr());
          this.skipNewlines();
          if (this.check(",")) {
            this.advance();
            this.skipNewlines();
          } else {
            break;
          }
        }
        this.expect(")");
      }
      return { kind: "raise", event, args, span: t.span };
    }

    if (this.isKeyword("repeat")) {
      return this.parseRepeatStmt();
    }

    if (
      this.isKeyword("retry") &&
      (this.peek(1).kind === "{" ||
        this.peek(1).kind === "(" ||
        this.peek(1).kind === "newline" ||
        this.peek(1).kind === ";" ||
        this.peek(1).kind === "}" ||
        this.peek(1).kind === "->" ||
        this.peek(1).kind === "eof" ||
        this.isKeyword("else", 1) ||
        this.isKeyword("after", 1) ||
        this.isKeyword("max", 1) ||
        this.isKeyword("until", 1) ||
        this.isKeyword("under", 1))
    ) {
      return this.parseRetryStmt();
    }

    if (this.isKeyword("until")) {
      this.advance();
      const cond = this.parseExpr();
      return { kind: "until", cond, span: t.span };
    }

    if (this.isKeyword("postpone")) {
      this.advance();
      return { kind: "postpone", span: t.span };
    }

    if (this.isKeyword("errdefer")) {
      throw new ParseError("Use 'unwind' instead of 'errdefer' for error-only cleanup", t.span);
    }

    if (
      this.isKeyword("defer") ||
      (this.isKeyword("unwind") &&
        !["=", "+=", "-=", "(", ".", "["].includes(this.peek(1).kind))
    ) {
      const kw = this.advance().value;
      const onErrorOnly = kw === "unwind";
      const body = this.check("{") ? this.parseBlock() : this.parseStmts();
      return { kind: "defer", onErrorOnly, body, span: t.span };
    }

    if (this.isKeyword("commit")) {
      this.advance();
      return { kind: "commit", span: t.span };
    }

    if (this.isKeyword("rollback")) {
      this.advance();
      if (this.check("newline") || this.check(";") || this.check("}") || this.check("eof")) {
        return { kind: "rollback", span: t.span };
      }
      return { kind: "rollback", reason: this.parseExpr(), span: t.span };
    }

    if (this.isKeyword("assert")) {
      this.advance();
      const cond = this.parseExpr();
      let message: Expr | undefined;
      if (this.check(",")) {
        this.advance();
        message = this.parseExpr();
      }
      return { kind: "assert", cond, message, span: t.span };
    }

    if (this.isKeyword("mock") && this.peek(1).kind === "ident") {
      const mSpan = this.advance().span;
      let target = this.expect("ident").value;
      while (this.check(".") && this.peek(1).kind === "ident") {
        this.advance();
        target += "." + this.expect("ident").value;
      }
      const params: string[] = [];
      if (this.check("(")) {
        this.advance();
        this.skipNewlines();
        while (!this.check(")") && !this.check("eof")) {
          params.push(this.expect("ident").value);
          this.skipNewlines();
          if (this.check(",")) { this.advance(); this.skipNewlines(); }
          else break;
        }
        this.expect(")");
      }
      if (this.check("=>")) this.advance();
      else this.expect("=");
      const body = this.parseExpr();
      return { kind: "mock", target, params, body, span: mSpan };
    }

    if (this.isKeyword("simulate") && (this.peek(1).kind === "(" || this.peek(1).kind === "{")) {
      const sSpan = this.advance().span;
      let seed: Expr | undefined;
      if (this.check("(")) {
        this.advance();
        this.skipNewlines();
        if (!this.check(")")) {
          if (this.check("ident") && this.peek(1).kind === ":") {
            this.advance();
            this.advance();
          }
          seed = this.parseExpr();
        }
        this.skipNewlines();
        this.expect(")");
      }
      const body = this.parseBlock();
      return { kind: "simulate", seed, body, span: sSpan };
    }

    if (this.isKeyword("emit")) {
      this.advance();
      const port = this.expect("ident").value;
      const args: Expr[] = [];
      if (this.check("(")) {
        const named: Array<{ name: string; value: Expr }> = [];
        this.parseCallArgs(args, named);
      }
      return { kind: "emit", port, args, span: t.span };
    }

    if (this.isKeyword("return")) {
      this.advance();
      if (this.check("newline") || this.check(";") || this.check("}") || this.check("eof")) {
        return { kind: "return", span: t.span };
      }
      return { kind: "return", value: this.parseExpr(), span: t.span };
    }

    if (this.isKeyword("if")) {
      this.advance();
      const cond = this.parseCondExpr();
      const thenBranch = this.parseBlock();
      let elseBranch: Stmt[] = [];
      let elseOff = 0;
      while (this.peek(elseOff).kind === "newline") elseOff++;
      if (this.peek(elseOff).kind === "ident" && this.peek(elseOff).value === "else") {
        this.skipNewlines();
        this.advance();
        if (this.isKeyword("if")) elseBranch = [this.parseStmt()];
        else elseBranch = this.parseBlock();
      }
      return { kind: "if", cond, thenBranch, elseBranch, span: t.span };
    }

    if (this.isKeyword("break")) {
      this.advance();
      return { kind: "break", span: t.span };
    }

    if (this.isKeyword("continue")) {
      this.advance();
      return { kind: "continue", span: t.span };
    }

    if (this.isKeyword("while")) {
      this.advance();
      const cond = this.parseCondExpr();
      let maxIter = 2147483647;
      if (this.isKeyword("max")) {
        this.advance();
        const maxTok = this.expect("int");
        maxIter = Math.max(0, Math.min(2147483647, Number(maxTok.value)));
      }
      const body = this.parseBlock();
      const guardBreak: Stmt = {
        kind: "if",
        cond: { kind: "unary", op: "!", expr: cond, span: cond.span },
        thenBranch: [{ kind: "break", span: t.span }],
        elseBranch: [],
        span: t.span,
      };
      return {
        kind: "for",
        iterVar: "_",
        iterable: {
          kind: "range",
          start: { kind: "int", value: 0, span: t.span },
          end: { kind: "int", value: maxIter, span: t.span },
          inclusive: false,
          span: t.span,
        },
        body: [guardBreak, ...body],
        noFuelHoist: true,
        span: t.span,
      };
    }

    if (this.isKeyword("shared") && this.peek(1).kind === "ident" && this.peek(2).kind === "=") {
      this.advance(); // 'shared'
      const name = this.expect("ident").value;
      this.expect("=");
      const elemType = this.expect("ident").value;
      this.expect("[");
      const szTok = this.expect("int");
      this.expect("]");
      return { kind: "shared_decl", name, elemType, size: Number(szTok.value), span: t.span };
    }

    if (
      this.isKeyword("gpu") &&
      this.peek(1).kind === "." &&
      this.peek(2).kind === "ident" &&
      this.peek(2).value === "batch" &&
      this.peek(3).kind === "("
    ) {
      this.advance(); // 'gpu'
      this.advance(); // '.'
      this.advance(); // 'batch'
      this.expect("(");
      const vars: Array<{ name: string; isVar: boolean }> = [];
      this.skipNewlines();
      while (!this.check(")") && !this.check("eof")) {
        let isVar = false;
        if (this.isKeyword("var")) {
          this.advance();
          isVar = true;
        }
        const vName = this.expect("ident").value;
        vars.push({ name: vName, isVar });
        this.skipNewlines();
        if (this.check(",")) {
          this.advance();
          this.skipNewlines();
        } else {
          break;
        }
      }
      this.expect(")");
      const body = this.parseBlock();
      return { kind: "gpu_batch", vars, body, span: t.span };
    }

    if (this.isKeyword("parallel") && this.isKeyword("for", 1)) {
      this.advance();
      this.advance();
      const iterVar = this.expect("ident").value;
      this.expectKeyword("in");
      const iterable = this.parseExpr();
      const body = this.parseBlock();
      return { kind: "for", iterVar, iterable, body, isParallel: true, span: t.span };
    }

    if (this.isKeyword("for")) {
      this.advance();
      const iterVar = this.expect("ident").value;
      this.expectKeyword("in");
      const iterable = this.parseCondExpr();
      const body = this.parseBlock();
      return { kind: "for", iterVar, iterable, body, span: t.span };
    }

    if (
      this.isKeyword("with") &&
      !["=", "+=", "-=", "(", "{", ".", "newline", ";", "}", "eof"].includes(this.peek(1).kind)
    ) {
      const wSpan = this.advance().span;
      const prevDis = this.disallowPostfixWith;
      this.disallowPostfixWith = true;
      let target: Expr;
      try {
        target = this.parsePostfix();
      } finally {
        this.disallowPostfixWith = prevDis;
      }
      this.inWithScope++;
      let body: Stmt[];
      try {
        body = this.parseBlock();
      } finally {
        this.inWithScope--;
      }
      return { kind: "with_scope", target, body, span: wSpan };
    }

    if (this.isKeyword("sealed") && this.isKeyword("var", 1)) {
      const decl = this.parseVarDecls(true, false)[0]!;
      return { kind: "var", decl, span: decl.span };
    }

    if (this.isKeyword("transient") && this.isKeyword("var", 1)) {
      const decl = this.parseVarDecls(false, true)[0]!;
      return { kind: "var", decl, span: decl.span };
    }

    if (this.isKeyword("var")) {
      const decl = this.parseVarDecls(false, false)[0]!;
      return { kind: "var", decl, span: decl.span };
    }

    if (
      t.kind === "ident" &&
      this.peek(1).kind === ":" &&
      this.peek(2).kind === "ident"
    ) {
      // Look ahead past optional `soa`/`aos`, dotted unit type, `[]`, `?` to verify `=` follows
      let off = 2;
      if (this.peek(off).kind === "ident" && (this.peek(off).value === "soa" || this.peek(off).value === "aos") && this.peek(off + 1).kind === "ident") off++;
      off++;
      while (this.peek(off).kind === "." && this.peek(off + 1).kind === "ident") off += 2;
      while (this.peek(off).kind === "[" && this.peek(off + 1).kind === "]") off += 2;
      if (this.peek(off).kind === "?") off++;
      if (this.peek(off).kind === "=") {
        const name = this.advance().value;
        this.advance(); // ':'
        const typeName = this.parseTypeName();
        this.advance(); // '='
        const value = this.parseExpr();
        return { kind: "assign", name, typeName, op: "=", value, span: t.span };
      }
    }

    if (
      t.kind === "ident" &&
      (this.peek(1).kind === "=" || this.peek(1).kind === "+=" || this.peek(1).kind === "-=")
    ) {
      const name = this.advance().value;
      const op = this.advance().kind as "=" | "+=" | "-=";
      const value = this.parseExpr();
      return { kind: "assign", name, op, value, span: t.span };
    }

    const expr = this.parseExpr();
    if (
      (expr.kind === "index" || expr.kind === "prop" || expr.kind === "subject_prop") &&
      (this.check("=") || this.check("+=") || this.check("-="))
    ) {
      const op = this.advance().kind as "=" | "+=" | "-=";
      const value = this.parseExpr();
      const target: Expr =
        expr.kind === "subject_prop"
          ? { kind: "subject", span: expr.span }
          : expr.object;
      const index: Expr =
        expr.kind === "index"
          ? expr.index
          : { kind: "string", parts: [{ kind: "text", value: expr.prop }], span: expr.span };
      return { kind: "index_assign", target, index, op, value, span: expr.span };
    }
    return { kind: "expr", expr, span: expr.span };
  }

  parseExpr(): Expr {
    return this.parsePipe();
  }

  private parsePipe(): Expr {
    let left = this.parseTernary();
    while (this.peekPastNewlines("|>")) {
      this.skipNewlines();
      const span = this.expect("|>").span;
      this.skipNewlines();
      const stage = this.parsePipeStage();
      left = { kind: "pipe", left, stage, span };
    }
    return left;
  }

  private parsePipeStage(): PipeStage {
    let stage: PipeStage;
    if (this.check("shell")) {
      const tok = this.advance();
      stage = { kind: "shell", parts: parseShellCommand(tok.value) };
    } else if (this.check("ident") && this.peek(1).kind === "=>") {
      const param = this.advance().value;
      this.advance();
      const body = this.parseTernary();
      stage = { kind: "lambda", params: [param], body };
    } else {
      let name =
        this.isKeyword("parallel") || this.isKeyword("race")
          ? this.advance().value
          : this.expect("ident").value;
      while (this.check(".")) {
        this.advance();
        const seg = this.check("keyword") ? this.advance().value : this.expect("ident").value;
        name += "." + seg;
      }

      const args: Expr[] = [];
      const namedArgs: Array<{ name: string; value: Expr }> = [];
      if (this.check("(")) {
        this.parseCallArgs(args, namedArgs);
      }
      stage = { kind: "verb", name, args, namedArgs };
    }
    if (this.isKeyword("under")) {
      stage.underContexts = this.parsePolicyRefList();
    }
    return stage;
  }

  private parseTernary(): Expr {
    if (
      (this.isKeyword("forall") || this.isKeyword("exists")) &&
      this.peek(1).kind === "ident" &&
      this.isKeyword("in", 2)
    ) {
      const opTok = this.advance();
      const op = opTok.value as "forall" | "exists";
      const iterVar = this.expect("ident").value;
      this.expectKeyword("in");
      const domain = this.parseRange();
      this.expect(":");
      this.skipNewlines();
      const body = this.parseTernary();
      return { kind: "quantifier", op, iterVar, domain, body, span: opTok.span };
    }
    const cond = this.parseRange();
    if (this.check("?") || this.peekPastNewlines("?")) {
      if (!this.check("?")) this.skipNewlines();
      const span = this.advance().span;
      this.skipNewlines();
      const thenExpr = this.parseExpr();
      if (this.peekPastNewlines(":")) this.skipNewlines();
      this.expect(":");
      this.skipNewlines();
      const elseExpr = this.parseExpr();
      return { kind: "ternary", cond, thenExpr, elseExpr, span };
    }
    return cond;
  }

  private parseRange(): Expr {
    const left = this.parseOr();
    if (this.check("..") || this.check("..=")) {
      const tok = this.advance();
      this.skipNewlines();
      const right = this.parseOr();
      return { kind: "range", start: left, end: right, inclusive: tok.kind === "..=", span: tok.span };
    }
    return left;
  }

  private parseOr(): Expr {
    let left = this.parseAnd();
    while (this.check("||") || this.check("??")) {
      const op = this.advance();
      this.skipNewlines();
      const right = this.parseAnd();
      left = { kind: "binary", op: op.value, left, right, span: op.span };
    }
    return left;
  }

  private parseAnd(): Expr {
    let left = this.parseCmp();
    while (this.check("&&")) {
      const op = this.advance();
      this.skipNewlines();
      const right = this.parseCmp();
      left = { kind: "binary", op: op.value, left, right, span: op.span };
    }
    return left;
  }

  private parseCmp(): Expr {
    let left = this.parseBitOr();
    const IS_TYPE_MAP: Record<string, string> = {
      str: "string",
      string: "string",
      int: "number",
      float: "number",
      num: "number",
      number: "number",
      bool: "bool",
      list: "list",
      record: "record",
      null: "null",
    };
    const matchIsType = (offset: number): string | undefined => {
      const tok = this.peek(offset);
      if (tok.kind === "null") return "null";
      if (tok.kind === "ident" && Object.hasOwn(IS_TYPE_MAP, tok.value)) return IS_TYPE_MAP[tok.value];
      return undefined;
    };
    while (true) {
      if (
        this.check("==") || this.check("!=") ||
        this.check("<") || this.check("<=") ||
        this.check(">") || this.check(">=")
      ) {
        const op = this.advance();
        this.skipNewlines();
        const right = this.parseBitOr();
        left = { kind: "binary", op: op.value, left, right, span: op.span };
        continue;
      }
      if (this.peek().kind === "ident" && this.peek().value === "is") {
        const isTok = this.peek();
        let negated = false;
        let mapped: string | undefined;
        if (this.peek(1).kind === "ident" && this.peek(1).value === "not") {
          mapped = matchIsType(2);
          if (mapped !== undefined) {
            negated = true;
            this.advance(); // is
            this.advance(); // not
            this.advance(); // type
          }
        } else {
          mapped = matchIsType(1);
          if (mapped !== undefined) {
            this.advance(); // is
            this.advance(); // type
          }
        }
        if (mapped !== undefined) {
          const op = negated ? "!=" : "==";
          if (mapped === "null") {
            left = { kind: "binary", op, left, right: { kind: "null", span: isTok.span }, span: isTok.span };
          } else {
            const typeCall: Expr = {
              kind: "call",
              callee: { kind: "ident", name: "type_of", span: isTok.span },
              args: [left],
              namedArgs: [],
              span: isTok.span,
            };
            left = {
              kind: "binary",
              op,
              left: typeCall,
              right: { kind: "string", parts: [{ kind: "text", value: mapped }], span: isTok.span },
              span: isTok.span,
            };
          }
          continue;
        }
      }
      break;
    }
    return left;
  }

  private parseBitOr(): Expr {
    let left = this.parseBitXor();
    while (this.check("|")) {
      const op = this.advance();
      this.skipNewlines();
      const right = this.parseBitXor();
      left = {
        kind: "call",
        callee: { kind: "prop", object: left, prop: "or", span: op.span },
        args: [right],
        namedArgs: [],
        span: op.span,
      };
    }
    return left;
  }

  private parseBitXor(): Expr {
    let left = this.parseBitAnd();
    while (this.check("^")) {
      const op = this.advance();
      this.skipNewlines();
      const right = this.parseBitAnd();
      left = {
        kind: "call",
        callee: { kind: "prop", object: left, prop: "xor", span: op.span },
        args: [right],
        namedArgs: [],
        span: op.span,
      };
    }
    return left;
  }

  private parseBitAnd(): Expr {
    let left = this.parseShift();
    while (this.check("&")) {
      const op = this.advance();
      this.skipNewlines();
      const right = this.parseShift();
      left = {
        kind: "call",
        callee: { kind: "prop", object: left, prop: "and", span: op.span },
        args: [right],
        namedArgs: [],
        span: op.span,
      };
    }
    return left;
  }

  private parseShift(): Expr {
    let left = this.parseAdd();
    while (this.check("<<") || this.check(">>") || this.check(">>>")) {
      const op = this.advance();
      this.skipNewlines();
      const right = this.parseAdd();
      if (op.kind === ">>>") {
        left = {
          kind: "call",
          callee: {
            kind: "prop",
            object: { kind: "prop", object: left, prop: "shr", span: op.span },
            prop: "u",
            span: op.span,
          },
          args: [right],
          namedArgs: [],
          span: op.span,
        };
      } else {
        const prop = op.kind === "<<" ? "shl" : "shr";
        left = {
          kind: "call",
          callee: { kind: "prop", object: left, prop, span: op.span },
          args: [right],
          namedArgs: [],
          span: op.span,
        };
      }
    }
    return left;
  }

  private parseAdd(): Expr {
    let left = this.parseMul();
    while (this.check("+") || this.check("-") || this.check("+%") || this.check("-%")) {
      const op = this.advance();
      this.skipNewlines();
      const right = this.parseMul();
      if (op.kind === "+%" || op.kind === "-%") {
        left = {
          kind: "call",
          callee: {
            kind: "prop",
            object: { kind: "prop", object: left, prop: "wrap", span: op.span },
            prop: op.kind === "+%" ? "add" : "sub",
            span: op.span,
          },
          args: [right],
          namedArgs: [],
          span: op.span,
        };
      } else {
        left = { kind: "binary", op: op.value, left, right, span: op.span };
      }
    }
    return left;
  }

  private parseMul(): Expr {
    let left = this.parseUnary();
    while (this.check("*") || this.check("/") || this.check("%") || this.check("*%")) {
      const op = this.advance();
      this.skipNewlines();
      const right = this.parseUnary();
      if (op.kind === "*%") {
        left = {
          kind: "call",
          callee: {
            kind: "prop",
            object: { kind: "prop", object: left, prop: "wrap", span: op.span },
            prop: "mul",
            span: op.span,
          },
          args: [right],
          namedArgs: [],
          span: op.span,
        };
      } else {
        left = { kind: "binary", op: op.value, left, right, span: op.span };
      }
    }
    return left;
  }

  private parseUnary(): Expr {
    if (this.check("!") || this.check("-")) {
      const op = this.advance();
      return { kind: "unary", op: op.value as "!" | "-", expr: this.parseUnary(), span: op.span };
    }
    if (this.check("~")) {
      const op = this.advance();
      return {
        kind: "call",
        callee: { kind: "prop", object: this.parseUnary(), prop: "not", span: op.span },
        args: [],
        namedArgs: [],
        span: op.span,
      };
    }
    if (this.isKeyword("try")) {
      const span = this.advance().span;
      if (this.check("{")) {
        return { kind: "try_block", body: this.parseBlock(), span };
      }
      return { kind: "try", expr: this.parseUnary(), span };
    }
    return this.parsePostfix();
  }

  private parsePostfix(): Expr {
    let expr = this.parsePrimary();
    while (true) {
      if (
        this.check(".") || this.check("?.") ||
        this.isNewlineDotChainAhead()
      ) {
        this.skipNewlines();
        const span = this.advance().span;
        const prop =
          this.check("ident") || this.check("keyword")
            ? this.advance().value
            : this.expect("ident").value;
        if (expr.kind === "ident" && /^[A-Z]/.test(prop) && this.isStructLitAhead()) {
          const rawEntries = this.parseRecordEntries();
          const spreads = rawEntries.filter((e) => e.spread);
          const entries = rawEntries.filter((e) => !e.spread).map((e) => ({ key: e.key, value: e.value }));
          if (spreads.length > 0) {
            if (spreads.length > 1) {
              throw new ParseError(
                `Struct literal '${expr.name}.${prop}' supports at most one '...base' spread`,
                expr.span,
              );
            }
            expr = { kind: "struct_with", base: spreads[0]!.value, entries, span: expr.span };
          } else {
            expr = { kind: "struct_lit", structName: `${expr.name}.${prop}`, entries, span: expr.span };
          }
        } else {
          expr = { kind: "prop", object: expr, prop, span };
        }
      } else if (this.check("[")) {
        const closeOff = this.peekBracketCloseOffset(0);
        // Explicit generic function call: `firstOr[f32](xs, 0)` or `mod.firstOr[int](xs, 0)`
        if ((expr.kind === "ident" || expr.kind === "prop") && closeOff > 1 && this.peek(closeOff + 1).kind === "(") {
          const span = this.peek().span;
          const inner = this.parseBracketArgsRaw();
          const typeArgs = splitGenericArgs(inner);
          const args: Expr[] = [];
          const namedArgs: Array<{ name: string; value: Expr }> = [];
          this.parseCallArgs(args, namedArgs);
          expr = { kind: "call", callee: expr, typeArgs, args, namedArgs, span };
          continue;
        }
        // Unit-qualified generic struct/enum instantiation: `ds.RingBuf[f32].new(64)` or `ds.RingBuf[f32] { ... }`
        if (
          expr.kind === "prop" &&
          /^[A-Z][A-Za-z0-9]*[a-z]/.test(expr.prop) &&
          closeOff > 1 &&
          (this.peek(closeOff + 1).kind === "." || this.peek(closeOff + 1).kind === "{")
        ) {
          const inner = this.parseBracketArgsRaw();
          const instProp = `${expr.prop}[${inner}]`;
          if (expr.object.kind === "ident" && this.isStructLitAhead()) {
            const rawEntries = this.parseRecordEntries();
            const entries = rawEntries.filter((e) => !e.spread).map((e) => ({ key: e.key, value: e.value }));
            expr = { kind: "struct_lit", structName: `${expr.object.name}.${instProp}`, entries, span: expr.span };
          } else {
            expr = { kind: "prop", object: expr.object, prop: instProp, span: expr.span };
          }
          continue;
        }
        const span = this.advance().span;
        const index = this.parseExpr();
        this.expect("]");
        expr = { kind: "index", object: expr, index, span };
      } else if (this.check("(")) {
        const span = this.peek().span;
        const args: Expr[] = [];
        const namedArgs: Array<{ name: string; value: Expr }> = [];
        this.parseCallArgs(args, namedArgs);
        expr = { kind: "call", callee: expr, args, namedArgs, span };
      } else if (!this.disallowPostfixWith && this.isKeyword("with") && this.peek(1).kind === "{") {
        const span = this.peek().span;
        throw new ParseError(
          "Use spread syntax '{ ...val, field: newVal }' instead of 'val with { ... }' ('with' is reserved for 'with target { ... }' blocks)",
          span,
        );
      } else if (
        this.check("?") &&
        ["newline", ";", "}", ")", ",", "]", "|", "eof"].includes(this.peek(1).kind)
      ) {
        const span = this.advance().span;
        expr = { kind: "try_propagate", expr, span };
      } else {
        break;
      }
    }
    return expr;
  }

  private parseCallArgs(args: Expr[], namedArgs: Array<{ name: string; value: Expr }>): void {
    const prevNsl = this.noStructLit;
    this.noStructLit = false;
    try {
      this.expect("(");
      this.skipNewlines();
      while (!this.check(")") && !this.check("eof")) {
        if (this.check("ident") && this.peek(1).kind === ":") {
          const name = this.advance().value;
          this.advance();
          namedArgs.push({ name, value: this.parseExpr() });
        } else {
          args.push(this.parseExpr());
        }
        this.skipNewlines();
        if (this.check(",")) {
          this.advance();
          this.skipNewlines();
        } else {
          break;
        }
      }
      this.expect(")");
    } finally {
      this.noStructLit = prevNsl;
    }
  }

  private parsePrimary(): Expr {
    const t = this.peek();

    if (t.kind === "int") {
      this.advance();
      return { kind: "int", value: Number(t.value), raw: t.value, span: t.span };
    }
    if (t.kind === "float") {
      this.advance();
      return { kind: "float", value: Number(t.value), span: t.span };
    }
    if (t.kind === "duration") {
      this.advance();
      return { kind: "int", value: parseDurationMs(t.value), span: t.span };
    }
    if (t.kind === "size") {
      this.advance();
      return { kind: "int", value: parseSizeBytes(t.value), span: t.span };
    }
    if (t.kind === "bytes") {
      this.advance();
      return { kind: "bytes", value: t.value, span: t.span };
    }
    if (t.kind === "cstr") {
      this.advance();
      return { kind: "cstr", value: t.value, span: t.span };
    }
    if (t.kind === "string") {
      this.advance();
      return { kind: "string", parts: parseInterpolatedString(t.value, true), span: t.span };
    }
    if (t.kind === "raw") {
      this.advance();
      return { kind: "raw", tag: t.tag ?? "", value: t.value, span: t.span };
    }
    if (t.kind === "raw_interp") {
      this.advance();
      return { kind: "string", parts: parseInterpolatedString(t.value, false), span: t.span };
    }
    if (t.kind === "shell") {
      this.advance();
      return { kind: "shell", parts: parseShellCommand(t.value), span: t.span };
    }

    if (this.isKeyword("transact") || this.isKeyword("sandbox")) {
      const mode = this.advance().value as "transact" | "sandbox";
      const body = this.parseBlock();
      return { kind: "transact", mode, body, span: t.span };
    }

    if (this.isKeyword("under")) {
      this.advance();
      const contexts: PolicyRef[] = [this.parsePolicyRef()];
      while (this.check(",")) {
        this.advance();
        this.skipNewlines();
        contexts.push(this.parsePolicyRef());
      }
      const body = this.parseBlock();
      return { kind: "with_ctx", contexts, body, span: t.span };
    }

    if ((this.isKeyword("parallel") || this.isKeyword("race")) && this.peek(1).kind === "{") {
      const mode = this.advance().value as "parallel" | "race";
      this.expect("{");
      this.skipSeps();
      const branches: Array<{ name: string; expr: Expr; span: Span }> = [];
      while (!this.check("}") && !this.check("eof")) {
        const bTok = this.expect("ident");
        this.expect("=");
        const expr = this.parseExpr();
        branches.push({ name: bTok.value, expr, span: bTok.span });
        if (this.check(",")) this.advance();
        this.skipSeps();
      }
      this.expect("}");
      let underContexts: PolicyRef[] | undefined;
      if (this.isKeyword("under")) {
        underContexts = this.parsePolicyRefList();
      }
      return { kind: "concurrent_expr", mode, branches, underContexts, span: t.span };
    }

    if (this.isKeyword("match")) {
      return this.parseMatch();
    }

    if (this.check("wat_block")) {
      const wt = this.advance();
      return { kind: "inline_wasm", unsafe: false, rawWat: wt.value, span: wt.span };
    }

    if (this.isKeyword("unsafe") && this.peek(1).kind === "wat_block") {
      const us = this.advance();
      const wt = this.advance();
      return { kind: "inline_wasm", unsafe: true, rawWat: wt.value, span: us.span };
    }

    if (this.inTestBlock && this.isKeyword("start")) {
      this.advance();
      let target: string | undefined;
      let inputs: Expr | undefined;
      if (this.check("ident") && !this.isKeyword("under")) {
        target = this.advance().value;
        if (this.check("(")) {
          this.advance();
          this.skipNewlines();
          if (!this.check(")")) {
            if (this.check("{")) {
              inputs = this.parseExpr();
            } else {
              // named args: start Foo(repo: "a", sha: "b") -> record expr
              const entries: Array<{ key: string; value: Expr }> = [];
              while (!this.check(")") && !this.check("eof")) {
                const k = this.expect("ident").value;
                this.expect(":");
                entries.push({ key: k, value: this.parseExpr() });
                this.skipNewlines();
                if (this.check(",")) { this.advance(); this.skipNewlines(); }
                else break;
              }
              inputs = { kind: "record", entries, span: t.span };
            }
          }
          this.skipNewlines();
          this.expect(")");
        }
      } else if (this.check("{")) {
        inputs = { kind: "record", entries: this.parseRecordEntries(), span: t.span };
      }
      let underContexts: PolicyRef[] | undefined;
      if (this.isKeyword("under")) {
        this.advance();
        underContexts = [this.parsePolicyRef()];
        while (this.check(",")) {
          this.advance();
          this.skipNewlines();
          underContexts.push(this.parsePolicyRef());
        }
      }
      return { kind: "start", target, inputs, underContexts, span: t.span };
    }

    if (t.kind === ".") {
      this.advance();
      if (this.check("ident")) {
        const prop = this.advance().value;
        if (/^[A-Z]/.test(prop) && this.isStructLitAhead()) {
          const rawEntries = this.parseRecordEntries();
          const spreads = rawEntries.filter((e) => e.spread);
          const entries = rawEntries.filter((e) => !e.spread).map((e) => ({ key: e.key, value: e.value }));
          if (spreads.length > 0) {
            if (spreads.length > 1) {
              throw new ParseError(
                `Struct literal '.${prop}' supports at most one '...base' spread`,
                t.span,
              );
            }
            return { kind: "struct_with", base: spreads[0]!.value, entries, span: t.span };
          }
          return { kind: "struct_lit", structName: `.${prop}`, entries, span: t.span };
        }
        return { kind: "subject_prop", prop, span: t.span };
      }
      return { kind: "subject", span: t.span };
    }

    if (t.kind === "[") {
      this.advance();
      const items: Expr[] = [];
      this.skipNewlines();
      while (!this.check("]") && !this.check("eof")) {
        if (this.check("...")) {
          const spSpan = this.advance().span;
          items.push({ kind: "spread", expr: this.parseExpr(), span: spSpan });
        } else {
          items.push(this.parseExpr());
        }
        this.skipNewlines();
        if (this.check(",")) {
          this.advance();
          this.skipNewlines();
        } else {
          break;
        }
      }
      this.expect("]");
      return { kind: "list", items, span: t.span };
    }

    if (t.kind === "{") {
      const entries = this.parseRecordEntries();
      return { kind: "record", entries, span: t.span };
    }

    if (t.kind === "(") {
      if (this.isParenLambda()) {
        this.advance();
        const params: string[] = [];
        this.skipNewlines();
        while (!this.check(")")) {
          params.push(this.expect("ident").value);
          this.skipNewlines();
          if (this.check(",")) {
            this.advance();
            this.skipNewlines();
          }
        }
        this.expect(")");
        this.expect("=>");
        const body = this.parseExpr();
        return { kind: "lambda", params, body, span: t.span };
      }
      this.advance();
      const prevNsl = this.noStructLit;
      this.noStructLit = false;
      try {
        this.skipNewlines();
        const inner = this.parseExpr();
        this.skipNewlines();
        if (this.check(",")) {
          const items: Expr[] = [inner];
          while (this.check(",")) {
            this.advance();
            this.skipNewlines();
            if (this.check(")")) break;
            items.push(this.parseExpr());
            this.skipNewlines();
          }
          this.expect(")");
          return { kind: "tuple", items, span: t.span };
        }
        this.expect(")");
        return inner;
      } finally {
        this.noStructLit = prevNsl;
      }
    }

    if (t.kind === "ident") {
      if ((t.value === "in" || t.value === "inState") && this.peek(1).kind === "(") {
        const span = this.advance().span;
        const args: Expr[] = [];
        const namedArgs: Array<{ name: string; value: Expr }> = [];
        this.parseCallArgs(args, namedArgs);
        if (args.length === 0) {
          throw new ParseError(`'${t.value}(...)' requires at least one state name`, span);
        }
        const flattenDotName = (arg: Expr): Expr => {
          if (arg.kind === "prop") {
            const base = flattenDotName(arg.object);
            if (base.kind === "ident") {
              return { kind: "ident", name: `${base.name}.${arg.prop}`, span: arg.span };
            }
          }
          return arg;
        };
        const makeCheck = (arg: Expr): Expr => ({
          kind: "call",
          callee: { kind: "ident", name: "inState", span },
          args: [flattenDotName(arg)],
          namedArgs: [],
          span,
        });
        let acc = makeCheck(args[0]!);
        for (let i = 1; i < args.length; i++) {
          acc = { kind: "binary", op: "||", left: acc, right: makeCheck(args[i]!), span };
        }
        return acc;
      }
      if (t.value === "fn" && this.peek(1).kind === "(") {
        throw new ParseError(
          `Inline 'fn(...) { ... }' lambdas are not supported (hint: use '.' for the current pipe item like '| map(fs.read(.))', arrow 'x => expr', or declare a top-level 'fn' and pass '| map(myFn)')`,
          t.span,
        );
      }
      if (t.value === "if") {
        const ifSpan = this.advance().span;
        const cond = this.parseCondExpr();
        const thenBranch = this.parseBlock();
        let elseBranch: Stmt[] = [];
        let elseOff = 0;
        while (this.peek(elseOff).kind === "newline") elseOff++;
        if (this.peek(elseOff).kind === "ident" && this.peek(elseOff).value === "else") {
          this.skipNewlines();
          this.advance();
          if (this.isKeyword("if")) {
            const nested = this.parsePrimary();
            elseBranch = [{ kind: "expr", expr: nested, span: nested.span }];
          } else {
            elseBranch = this.parseBlock();
          }
        }
        return {
          kind: "match",
          subject: { kind: "null", span: ifSpan },
          arms: [
            { pattern: { kind: "wildcard", span: ifSpan }, guard: cond, body: thenBranch, span: ifSpan },
            { pattern: { kind: "wildcard", span: ifSpan }, body: elseBranch, span: ifSpan },
          ],
          span: ifSpan,
        };
      }
      if (!this.disallowArrowLambda && this.peek(1).kind === "=>") {
        const param = this.advance().value;
        this.advance();
        const body = this.parseExpr();
        return { kind: "lambda", params: [param], body, span: t.span };
      }
      // Nominal struct literal: `Token { kind: K, start, end }` or spread update `Token { ...base, start: 1 }`
      if (/^[A-Z]/.test(t.value) && this.isStructLitAhead(1)) {
        this.advance();
        const rawEntries = this.parseRecordEntries();
        const spreads = rawEntries.filter((e) => e.spread);
        const entries = rawEntries.filter((e) => !e.spread).map((e) => ({ key: e.key, value: e.value }));
        if (spreads.length > 0) {
          if (spreads.length > 1) {
            throw new ParseError(
              `Struct literal '${t.value}' supports at most one '...base' spread`,
              t.span.line,
              t.span.col,
            );
          }
          return { kind: "struct_with", base: spreads[0]!.value, entries, span: t.span };
        }
        return { kind: "struct_lit", structName: t.value, entries, span: t.span };
      }
      // Generic type instantiation: `RingBuf[f32] { ... }`, `RingBuf[f32].new(64)`, `Matrix[f32, 4, 4] { ... }`, `Option[int].Some(1)`
      if (
        this.peek(1).kind === "[" &&
        this.peek(2).kind !== "]" &&
        (this.parsedGenericTypeNames.has(t.value) ||
          (/^[A-Z][A-Za-z0-9]*[a-z]/.test(t.value) && !this.activeTypeParams.has(t.value) && !this.parsedStructNames.has(t.value)))
      ) {
        const closeOff = this.peekBracketCloseOffset(1);
        const nextKind = closeOff > 1 ? this.peek(closeOff + 1).kind : "";
        if (
          closeOff > 1 &&
          (nextKind === "{" || (this.parsedGenericTypeNames.has(t.value) && nextKind === "."))
        ) {
          const span = this.advance().span;
          const inner = this.parseBracketArgsRaw();
          const instName = `${t.value}[${inner}]`;
          if (this.isStructLitAhead()) {
            const rawEntries = this.parseRecordEntries();
            const spreads = rawEntries.filter((e) => e.spread);
            const entries = rawEntries.filter((e) => !e.spread).map((e) => ({ key: e.key, value: e.value }));
            if (spreads.length > 0) {
              return { kind: "struct_with", base: spreads[0]!.value, entries, span };
            }
            return { kind: "struct_lit", structName: instName, entries, span };
          }
          return { kind: "ident", name: instName, span };
        }
      }
      // Typed array, SoA, & AoS constructors: `i32[n]`, `i32[n; fill]`, `i32[]`, `i32[](cap: n)`, `Token[]`, `Point[n]`, `T[cap]`, `soa Node[n]`, `aos Node[n]`
      const scalarArrayTypes = new Set([
        "i8", "u8", "i16", "u16", "i32", "u32", "i64", "u64", "f32", "f64", "bool", "int", "float",
      ]);
      const isSoaArray =
        t.value === "soa" &&
        this.peek(1).kind === "ident" &&
        (this.peek(2).kind === "[" || (this.peek(2).kind === "." && this.peek(3).kind === "ident" && this.peek(4).kind === "["));
      const isAosArray =
        t.value === "aos" &&
        this.peek(1).kind === "ident" &&
        (this.peek(2).kind === "[" || (this.peek(2).kind === "." && this.peek(3).kind === "ident" && this.peek(4).kind === "["));
      const isScalarArray = scalarArrayTypes.has(t.value) && this.peek(1).kind === "[";
      const isStructEmptyArray = /^[A-Z]/.test(t.value) && this.peek(1).kind === "[" && this.peek(2).kind === "]";
      const isStructSizedArray = this.parsedStructNames.has(t.value) && this.peek(1).kind === "[";
      const isGenericParamArray = this.activeTypeParams.has(t.value) && this.peek(1).kind === "[";
      if (isSoaArray || isAosArray || isScalarArray || isStructEmptyArray || isStructSizedArray || isGenericParamArray) {
        const span = t.span;
        let soa = false;
        let aos = false;
        let elemType: string;
        if (isSoaArray) {
          this.advance(); // 'soa'
          soa = true;
          elemType = this.expect("ident").value;
          if (this.check(".") && this.peek(1).kind === "ident") {
            this.advance();
            elemType += "." + this.expect("ident").value;
          }
        } else if (isAosArray) {
          this.advance(); // 'aos'
          aos = true;
          elemType = this.expect("ident").value;
          if (this.check(".") && this.peek(1).kind === "ident") {
            this.advance();
            elemType += "." + this.expect("ident").value;
          }
        } else {
          elemType = this.advance().value;
        }
        this.expect("[");
        let sizeExpr: Expr | undefined;
        let fillExpr: Expr | undefined;
        let capExpr: Expr | undefined;
        if (!this.check("]")) {
          sizeExpr = this.parseExpr();
          if (this.check(";")) {
            this.advance();
            fillExpr = this.parseExpr();
          }
        }
        this.expect("]");
        if (this.check("(")) {
          const args: Expr[] = [];
          const namedArgs: Array<{ name: string; value: Expr }> = [];
          this.parseCallArgs(args, namedArgs);
          const capNamed = namedArgs.find((na) => na.name === "cap");
          capExpr = capNamed ? capNamed.value : args[0];
        }
        return { kind: "typed_array", elemType, sizeExpr, fillExpr, capExpr, soa: soa || undefined, aos: aos || undefined, span };
      }
      this.advance();
      if (t.value === "true") return { kind: "bool", value: true, span: t.span };
      if (t.value === "false") return { kind: "bool", value: false, span: t.span };
      if (t.value === "null") return { kind: "null", span: t.span };
      return { kind: "ident", name: t.value, span: t.span };
    }

    throw new ParseError(`Unexpected token ${t.kind} ('${t.value}')`, t.span);
  }

  private parseMatch(): Expr {
    const span = this.expectKeyword("match").span;
    const subject = this.parseCondExpr();
    this.expect("{");
    const arms: MatchArm[] = [];
    this.skipSeps();
    while (!this.check("}") && !this.check("eof")) {
      const armSpan = this.peek().span;
      const pattern = this.parseMatchPattern(true);
      let guard: Expr | undefined;
      if (this.isKeyword("when")) {
        this.advance();
        const prev = this.disallowArrowLambda;
        this.disallowArrowLambda = true;
        try {
          guard = this.parseExpr();
        } finally {
          this.disallowArrowLambda = prev;
        }
      }
      let body: Stmt[];
      const isTargetMatch = getTargetMatchKind(subject) !== null;
      if (isTargetMatch && this.check("->")) {
        throw new ParseError(
          "Use '=>' for match arms; '->' is reserved for state transitions",
          this.peek().span,
        );
      }
      if (this.check("->")) {
        const target = this.parseTransitionTarget();
        body = [{ kind: "transition", target, span: target.span }];
      } else {
        this.expect("=>");
        this.skipNewlines();
        if (this.check("{") && !this.isRecordAhead()) {
          body = this.parseBlock();
        } else {
          body = this.parseStmts();
        }
      }
      arms.push({ pattern, guard, body, span: armSpan });
      if (this.check(",")) this.advance();
      this.skipSeps();
    }
    this.expect("}");
    return { kind: "match", subject, arms, span };
  }

  private isRecordAhead(): boolean {
    if (!this.check("{")) return false;
    let off = 1;
    while (this.peek(off).kind === "newline") off++;
    const next = this.peek(off);
    if (next.kind === "...") return true;
    if ((next.kind === "ident" || next.kind === "string") && this.peek(off + 1).kind === ":") return true;
    if (next.kind === "ident" && this.peek(off + 1).kind === ",") return true;
    return false;
  }

  private parseMatchPattern(allowComma = false): MatchPattern {
    const first = this.parseSinglePattern();
    if (this.check("|")) {
      throw new ParseError(
        "Use comma-separated match patterns ('a, b => ...') instead of '|' ('|' is bitwise OR)",
        this.peek().span,
      );
    }
    if (!(allowComma && this.check(","))) return first;
    const patterns: MatchPattern[] = [first];
    while (allowComma && this.check(",")) {
      this.advance();
      this.skipNewlines();
      patterns.push(this.parseSinglePattern());
      if (this.check("|")) {
        throw new ParseError(
          "Use comma-separated match patterns ('a, b => ...') instead of '|' ('|' is bitwise OR)",
          this.peek().span,
        );
      }
    }
    return { kind: "or", patterns, span: first.span };
  }

  private parseSignedNumber(): { value: number; span: Span } {
    let sign = 1;
    const startSpan = this.peek().span;
    if (this.check("-")) {
      sign = -1;
      this.advance();
    }
    const tok = this.peek();
    if (tok.kind === "int" || tok.kind === "float") {
      this.advance();
      return { value: sign * Number(tok.value), span: startSpan };
    }
    throw new ParseError(`Expected number in match pattern, got '${tok.value}'`, tok.span);
  }

  private parseSinglePattern(): MatchPattern {
    const t = this.peek();

    if (
      t.kind === "int" ||
      t.kind === "float" ||
      (t.kind === "-" && (this.peek(1).kind === "int" || this.peek(1).kind === "float"))
    ) {
      const start = this.parseSignedNumber();
      if (this.check("..") || this.check("..=")) {
        const inclusive = this.advance().kind === "..=";
        const end = this.parseSignedNumber();
        return { kind: "range", start: start.value, end: end.value, inclusive, span: start.span };
      }
      return { kind: "literal", value: start.value, span: start.span };
    }

    if (t.kind === "string") {
      this.advance();
      const parts = parseInterpolatedString(t.value, true);
      const text = parts.map((p) => (p.kind === "text" ? p.value : "")).join("");
      return { kind: "literal", value: text, span: t.span };
    }

    if (t.kind === "raw") {
      this.advance();
      return { kind: "literal", value: t.value, span: t.span };
    }

    if (t.kind === "[") {
      this.advance();
      const items: MatchPattern[] = [];
      let rest: string | undefined;
      this.skipNewlines();
      while (!this.check("]") && !this.check("eof")) {
        if (this.check("...")) {
          this.advance();
          if (this.check("ident")) {
            rest = this.advance().value;
          } else {
            rest = "_";
          }
          this.skipNewlines();
          if (this.check(",")) {
            this.advance();
            this.skipNewlines();
          }
          break;
        }
        items.push(this.parseMatchPattern());
        this.skipNewlines();
        if (this.check(",")) {
          this.advance();
          this.skipNewlines();
        } else {
          break;
        }
      }
      this.expect("]");
      return { kind: "list", items, rest, span: t.span };
    }

    if (t.kind === "{") {
      this.advance();
      const fields: Array<{ key: string; pattern: MatchPattern }> = [];
      this.skipNewlines();
      while (!this.check("}") && !this.check("eof")) {
        if (this.check("..")) {
          this.advance();
          this.skipNewlines();
          if (this.check(",")) {
            this.advance();
            this.skipNewlines();
          }
          break;
        }
        const keyTok = this.expect("ident");
        if (this.check(":")) {
          this.advance();
          fields.push({ key: keyTok.value, pattern: this.parseMatchPattern() });
        } else {
          fields.push({
            key: keyTok.value,
            pattern: { kind: "binding", name: keyTok.value, span: keyTok.span },
          });
        }
        this.skipNewlines();
        if (this.check(",")) {
          this.advance();
          this.skipNewlines();
        } else {
          break;
        }
      }
      this.expect("}");
      return { kind: "record", fields, span: t.span };
    }

    const parseOptionalVariantArgs = (): MatchPattern[] | undefined => {
      if (!this.check("(")) return undefined;
      this.advance();
      this.skipNewlines();
      const args: MatchPattern[] = [];
      while (!this.check(")") && !this.check("eof")) {
        args.push(this.parseMatchPattern());
        this.skipNewlines();
        if (this.check(",")) {
          this.advance();
          this.skipNewlines();
        } else {
          break;
        }
      }
      this.expect(")");
      return args;
    };

    if (t.kind === "." && this.peek(1).kind === "ident") {
      this.advance();
      const variant = this.expect("ident").value;
      const args = parseOptionalVariantArgs();
      return { kind: "enum_variant", enumName: "", variant, ...(args ? { args } : {}), span: t.span };
    }

    if (t.kind === "ident") {
      this.advance();
      if (t.value === "_") return { kind: "wildcard", span: t.span };
      if (t.value === "true") return { kind: "literal", value: true, span: t.span };
      if (t.value === "false") return { kind: "literal", value: false, span: t.span };
      if (t.value === "null") return { kind: "literal", value: null, span: t.span };
      // Enum variant pattern: `TokenKind.Keyword`, `store.TokenKind.Keyword`, or module struct pattern `store.Token { ... }`
      if (this.check(".") && this.peek(1).kind === "ident") {
        this.advance();
        const seg2 = this.expect("ident").value;
        if (this.check(".") && this.peek(1).kind === "ident") {
          this.advance();
          const variant = this.expect("ident").value;
          const args = parseOptionalVariantArgs();
          return { kind: "enum_variant", enumName: `${t.value}.${seg2}`, variant, ...(args ? { args } : {}), span: t.span };
        }
        if (/^[A-Z]/.test(seg2) && this.check("{")) {
          this.advance();
          const fields: Array<{ key: string; pattern: MatchPattern }> = [];
          this.skipNewlines();
          while (!this.check("}") && !this.check("eof")) {
            if (this.check("..")) {
              this.advance();
              this.skipNewlines();
              if (this.check(",")) { this.advance(); this.skipNewlines(); }
              break;
            }
            const keyTok = this.expect("ident");
            if (this.check(":")) {
              this.advance();
              fields.push({ key: keyTok.value, pattern: this.parseMatchPattern() });
            } else {
              fields.push({ key: keyTok.value, pattern: { kind: "binding", name: keyTok.value, span: keyTok.span } });
            }
            this.skipNewlines();
            if (this.check(",")) { this.advance(); this.skipNewlines(); } else { break; }
          }
          this.expect("}");
          return { kind: "record", structName: `${t.value}.${seg2}`, fields, span: t.span };
        }
        const args = parseOptionalVariantArgs();
        return { kind: "enum_variant", enumName: t.value, variant: seg2, ...(args ? { args } : {}), span: t.span };
      }
      // Struct destructuring pattern: `Token { kind: TokenKind.Keyword, start }`
      if (/^[A-Z]/.test(t.value) && this.check("{")) {
        this.advance();
        const fields: Array<{ key: string; pattern: MatchPattern }> = [];
        this.skipNewlines();
        while (!this.check("}") && !this.check("eof")) {
          if (this.check("..")) {
            this.advance();
            this.skipNewlines();
            if (this.check(",")) { this.advance(); this.skipNewlines(); }
            break;
          }
          const keyTok = this.expect("ident");
          if (this.check(":")) {
            this.advance();
            fields.push({ key: keyTok.value, pattern: this.parseMatchPattern() });
          } else {
            fields.push({ key: keyTok.value, pattern: { kind: "binding", name: keyTok.value, span: keyTok.span } });
          }
          this.skipNewlines();
          if (this.check(",")) { this.advance(); this.skipNewlines(); } else { break; }
        }
        this.expect("}");
        return { kind: "record", structName: t.value, fields, span: t.span };
      }
      return { kind: "binding", name: t.value, span: t.span };
    }

    throw new ParseError(`Unexpected token in match pattern: ${t.kind} ('${t.value}')`, t.span);
  }

  private isParenLambda(): boolean {
    let off = 1;
    while (this.peek(off).kind === "newline") off++;
    while (this.peek(off).kind !== ")" && this.peek(off).kind !== "eof") {
      if (this.peek(off).kind !== "ident") return false;
      off++;
      while (this.peek(off).kind === "newline") off++;
      if (this.peek(off).kind === ",") {
        off++;
        while (this.peek(off).kind === "newline") off++;
      } else if (this.peek(off).kind !== ")") {
        return false;
      }
    }
    return this.peek(off).kind === ")" && this.peek(off + 1).kind === "=>";
  }
}

function parseInterpolatedString(raw: string, unescape: boolean): StringPart[] {
  const parts: StringPart[] = [];
  let textBuf = "";
  let i = 0;

  const flushText = () => {
    if (textBuf.length > 0) {
      parts.push({ kind: "text", value: textBuf });
      textBuf = "";
    }
  };

  while (i < raw.length) {
    const ch = raw[i];
    if (unescape && ch === "\\" && i + 1 < raw.length) {
      const next = raw[i + 1];
      switch (next) {
        case "n": textBuf += "\n"; i += 2; break;
        case "t": textBuf += "\t"; i += 2; break;
        case "r": textBuf += "\r"; i += 2; break;
        case "0": textBuf += "\0"; i += 2; break;
        case "x": {
          const hx = raw.slice(i + 2, i + 4);
          if (/^[0-9a-fA-F]{2}$/.test(hx)) {
            textBuf += String.fromCharCode(parseInt(hx, 16));
            i += 4;
          } else {
            textBuf += next;
            i += 2;
          }
          break;
        }
        case "u": {
          const hx = raw.slice(i + 2, i + 6);
          if (/^[0-9a-fA-F]{4}$/.test(hx)) {
            textBuf += String.fromCharCode(parseInt(hx, 16));
            i += 6;
          } else {
            textBuf += next;
            i += 2;
          }
          break;
        }
        case "\\": textBuf += "\\"; i += 2; break;
        case '"': textBuf += '"'; i += 2; break;
        case "$": textBuf += "$"; i += 2; break;
        default: textBuf += next; i += 2; break;
      }
      continue;
    }

    if (ch === "$" && raw[i + 1] === "{") {
      flushText();
      i += 2;
      let depth = 1;
      let exprSrc = "";
      while (i < raw.length && depth > 0) {
        if (raw[i] === "{") depth++;
        else if (raw[i] === "}") {
          depth--;
          if (depth === 0) {
            i++;
            break;
          }
        }
        exprSrc += raw[i++];
      }
      parts.push({ kind: "expr", expr: parseExprFromString(exprSrc) });
      continue;
    }

    textBuf += ch;
    i++;
  }

  flushText();
  if (parts.length === 0) parts.push({ kind: "text", value: "" });
  return parts;
}

function parseShellCommand(raw: string): ShellPart[] {
  const parts: ShellPart[] = [];
  let i = 0;

  while (i < raw.length) {
    while (i < raw.length && /\s/.test(raw[i])) i++;
    if (i >= raw.length) break;

    if (raw[i] === "$" && raw[i + 1] === "{") {
      i += 2;
      let depth = 1;
      let exprSrc = "";
      while (i < raw.length && depth > 0) {
        if (raw[i] === "{") depth++;
        else if (raw[i] === "}") {
          depth--;
          if (depth === 0) {
            i++;
            break;
          }
        }
        exprSrc += raw[i++];
      }
      parts.push({ kind: "expr", expr: parseExprFromString(exprSrc) });
      continue;
    }

    if (raw[i] === "$" && /[A-Za-z_]/.test(raw[i + 1] ?? "")) {
      i++;
      let name = "";
      while (i < raw.length && /[A-Za-z0-9_]/.test(raw[i])) name += raw[i++];
      parts.push({ kind: "expr", expr: { kind: "ident", name, span: { line: 1, col: 1 } } });
      continue;
    }

    if (raw[i] === '"' || raw[i] === "'") {
      const quote = raw[i++];
      let buf = "";
      while (i < raw.length && raw[i] !== quote) {
        if (quote === '"' && raw[i] === "\\" && i + 1 < raw.length && '"\\`$'.includes(raw[i + 1])) {
          buf += raw[i + 1];
          i += 2;
        } else {
          buf += raw[i++];
        }
      }
      if (raw[i] === quote) i++;
      if (quote === '"' && buf.includes("${")) {
        parts.push({
          kind: "expr",
          expr: { kind: "string", parts: parseInterpolatedString(buf, false), span: { line: 1, col: 1 } },
        });
      } else {
        parts.push({ kind: "word", value: buf });
      }
      continue;
    }

    let word = "";
    while (i < raw.length && !/\s/.test(raw[i])) {
      word += raw[i++];
    }
    parts.push({ kind: "word", value: word });
  }

  return parts;
}
