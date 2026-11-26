export interface Span {
  line: number;
  col: number;
}

export interface Program {
  uses: string[];
  inputs: InputDecl[];
  vars: VarDecl[];
  states: StateDecl[];
  topStmts: Stmt[];
  initialState?: string;
}

export interface InputDecl {
  name: string;
  typeName?: string;
  defaultExpr?: Expr;
  span: Span;
}

export interface VarDecl {
  name: string;
  typeName?: string;
  sealed: boolean;
  init: Expr;
  span: Span;
}

export interface Param {
  name: string;
  typeName?: string;
}

export interface StateDecl {
  name: string;
  isFinal: boolean;
  params: Param[];
  vars: VarDecl[];
  entry: Stmt[];
  exit: Stmt[];
  body: Stmt[];
  onHandlers: OnHandler[];
  timers: TimerHandler[];
  span: Span;
}

export interface OnHandler {
  event: string; // "*" for wildcard
  params: string[];
  guard?: Expr;
  action: Stmt[];
  target?: TransitionTarget;
  span: Span;
}

export interface TimerHandler {
  kind: "after" | "every";
  durationMs: number;
  durationRaw: string;
  guard?: Expr;
  action: Stmt[];
  target?: TransitionTarget;
  span: Span;
}

export interface TransitionTarget {
  state: string;
  args: Expr[];
  span: Span;
}

export type Stmt =
  | { kind: "assign"; name: string; op: "=" | "+=" | "-="; value: Expr; span: Span }
  | { kind: "var"; decl: VarDecl; span: Span }
  | { kind: "transition"; target: TransitionTarget; span: Span }
  | { kind: "return"; value?: Expr; span: Span }
  | { kind: "if"; cond: Expr; thenBranch: Stmt[]; elseBranch: Stmt[]; span: Span }
  | { kind: "for"; iterVar: string; iterable: Expr; body: Stmt[]; span: Span }
  | { kind: "expr"; expr: Expr; span: Span };

export type StringPart =
  | { kind: "text"; value: string }
  | { kind: "expr"; expr: Expr };

export type ShellPart =
  | { kind: "word"; value: string }
  | { kind: "expr"; expr: Expr };

export type Expr =
  | { kind: "int"; value: number; span: Span }
  | { kind: "float"; value: number; span: Span }
  | { kind: "bool"; value: boolean; span: Span }
  | { kind: "null"; span: Span }
  | { kind: "string"; parts: StringPart[]; span: Span }
  | { kind: "raw"; tag: string; value: string; span: Span }
  | { kind: "ident"; name: string; span: Span }
  | { kind: "subject"; span: Span } // `.`
  | { kind: "subject_prop"; prop: string; span: Span } // `.prop`
  | { kind: "list"; items: Expr[]; span: Span }
  | { kind: "record"; entries: Array<{ key: string; value: Expr }>; span: Span }
  | { kind: "prop"; object: Expr; prop: string; span: Span }
  | { kind: "index"; object: Expr; index: Expr; span: Span }
  | { kind: "call"; callee: Expr; args: Expr[]; namedArgs: Array<{ name: string; value: Expr }>; span: Span }
  | { kind: "shell"; parts: ShellPart[]; span: Span }
  | { kind: "cd"; dir: Expr; body: Stmt[]; span: Span }
  | { kind: "try"; expr: Expr; span: Span }
  | { kind: "unary"; op: "!" | "-"; expr: Expr; span: Span }
  | { kind: "binary"; op: string; left: Expr; right: Expr; span: Span }
  | { kind: "ternary"; cond: Expr; thenExpr: Expr; elseExpr: Expr; span: Span }
  | { kind: "lambda"; params: string[]; body: Expr; span: Span }
  | { kind: "pipe"; left: Expr; stage: PipeStage; span: Span };

export type PipeStage =
  | { kind: "verb"; name: string; args: Expr[]; namedArgs: Array<{ name: string; value: Expr }> }
  | { kind: "shell"; parts: ShellPart[] }
  | { kind: "lambda"; params: string[]; body: Expr };
