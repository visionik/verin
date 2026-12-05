import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import type { ConstDecl, ContractDecl, EnumDecl, FnDecl, PolicyDecl, Program, StructDecl, TraitDecl, UnitExportTable } from "./ast.ts";
import { parse } from "./parser.ts";
import { linkStdlib } from "./std-linker.ts";
import { mangleDotName, prepareUnitModule, type LightOopDiagnostic } from "./light-oop.ts";

export interface ModuleResolveOptions {
  baseDir?: string;
  modulePaths?: string[];
  virtualModules?: Record<string, string>;
  disableStdLink?: boolean;
}

function defaultAlias(specifier: string): string {
  const clean = specifier.replace(/\.(?:verin|st)$/, "");
  const parts = clean.split("/").filter(Boolean);
  const last = parts[parts.length - 1] ?? "mod";
  return last.replace(/[^A-Za-z0-9_]/g, "_");
}

function resolveModuleFile(
  specifier: string,
  baseDir: string,
  modulePaths: string[],
  virtualModules?: Record<string, string>,
): { key: string; source: string; dir: string } {
  const candidates: string[] = [];
  const hasKnownExt = specifier.endsWith(".verin") || specifier.endsWith(".st");
  const withVerin = hasKnownExt ? specifier : `${specifier}.verin`;
  const withSt = hasKnownExt ? specifier : `${specifier}.st`;

  if (virtualModules) {
    if (specifier in virtualModules) return { key: `virtual:${specifier}`, source: virtualModules[specifier], dir: baseDir };
    if (withVerin in virtualModules) return { key: `virtual:${withVerin}`, source: virtualModules[withVerin], dir: baseDir };
    if (withSt in virtualModules) return { key: `virtual:${withSt}`, source: virtualModules[withSt], dir: baseDir };
  }

  if (specifier.startsWith("./") || specifier.startsWith("../") || isAbsolute(specifier)) {
    candidates.push(resolve(baseDir, withVerin));
    if (withSt !== withVerin) candidates.push(resolve(baseDir, withSt));
    candidates.push(resolve(baseDir, specifier, "index.verin"));
    candidates.push(resolve(baseDir, specifier, "index.st"));
  } else {
    // Package import like `use acp/client` -> searches modulePaths, ./packages, ./lib, ./modules, plus built-in packages/
    const builtinPkgRoots: string[] = [];
    try {
      if (typeof import.meta?.url === "string" && import.meta.url.startsWith("file://")) {
        builtinPkgRoots.push(join(decodeURIComponent(new URL("..", import.meta.url).pathname), "packages"));
      }
    } catch {
      // ignore in restricted environments
    }
    const roots = [
      ...modulePaths,
      join(baseDir, "packages"),
      join(baseDir, "lib"),
      join(baseDir, "modules"),
      ...builtinPkgRoots,
      join(process.cwd(), "packages"),
      join(process.cwd(), "lib"),
      join(process.cwd(), "modules"),
    ];
    for (const root of roots) {
      candidates.push(resolve(root, withVerin));
      if (withSt !== withVerin) candidates.push(resolve(root, withSt));
      candidates.push(resolve(root, specifier, "index.verin"));
      candidates.push(resolve(root, specifier, "index.st"));
    }
  }

  for (const full of candidates) {
    if (existsSync(full)) {
      return { key: full, source: readFileSync(full, "utf8"), dir: dirname(full) };
    }
  }

  throw new Error(
    `Cannot resolve Verin module '${specifier}' (searched: ${candidates.slice(0, 4).join(", ")})`,
  );
}

/**
 * Resolves `use ./mod` and `use pkg/sub` imports recursively (cycle-safe), merging
 * imported `fn`, `frame`, `grammar`, `machine`, `protocol`, `edge`, and `use` capabilities
 * into the target Program. Functions are registered both directly (`fnName`) and under their
 * module namespace (`alias.fnName` -> `alias__fnName`).
 */
interface ResolveState {
  visited: Set<string>;
  unitCache: Map<string, { prog: Program; exports: UnitExportTable }>;
  usedUnitPrefixes: Set<string>;
  pendingDiagnostics: LightOopDiagnostic[];
}

export function resolveProgramImports(
  program: Program,
  options: ModuleResolveOptions = {},
  visitedOrState?: Set<string> | ResolveState,
): Program {
  const isRootCall = !visitedOrState || (visitedOrState instanceof Set && visitedOrState.size === 0);
  const state: ResolveState =
    visitedOrState && !(visitedOrState instanceof Set)
      ? visitedOrState
      : {
          visited: visitedOrState instanceof Set ? visitedOrState : new Set<string>(),
          unitCache: new Map(),
          usedUnitPrefixes: new Set(),
          pendingDiagnostics: [],
        };
  if (!program.imports || program.imports.length === 0) {
    return isRootCall ? linkStdlib(program, options) : program;
  }

  const baseDir = options.baseDir ?? process.cwd();
  const modulePaths = options.modulePaths ?? [];

  const mergedUses = new Set<string>(program.uses);
  const importedConsts: ConstDecl[] = [];
  const importedEnums: EnumDecl[] = [...(program.enums ?? [])];
  const importedBitsets = [...(program.bitsets ?? [])];
  const importedStructs: StructDecl[] = [...(program.structs ?? [])];
  const importedImpls = [...(program.impls ?? [])];
  const seenImplKeys = new Set(importedImpls.map((im) => `${im.protocol}:${im.targetType}`));
  const importedPolicies: PolicyDecl[] = [];
  const importedTraits: TraitDecl[] = [...(program.traits ?? [])];
  const importedContracts: ContractDecl[] = [...(program.contracts ?? [])];
  const importedFns: FnDecl[] = [];
  const seenHostFnNames = new Set((program.hostFns ?? []).map((h) => h.name));
  const importedHostFns = [...(program.hostFns ?? [])];
  const seenExternFnNames = new Set((program.externFns ?? []).map((e) => e.name));
  const importedExternFns = [...(program.externFns ?? [])];
  const importedCondDecls = [...(program.conditionalDecls ?? [])];
  const importedFrames = [...program.frames];
  const importedGrammars = [...program.grammars];
  const importedMachines: typeof program.machines = [];
  const importedProtocols = [...program.protocols];
  const importedEdges = [...program.edges];
  const unitExports: Record<string, UnitExportTable> = { ...(program.unitExports ?? {}) };

  const seenConstNames = new Set((program.consts ?? []).map((c) => c.name));
  const seenEnumNames = new Set((program.enums ?? []).map((e) => e.name));
  const seenBitsetNames = new Set((program.bitsets ?? []).map((b) => b.name));
  const seenStructNames = new Set((program.structs ?? []).map((s) => s.name));
  const seenPolicyNames = new Set((program.policies ?? []).map((p) => p.name));
  const seenTraitNames = new Set((program.traits ?? []).map((t) => t.name));
  const seenContractNames = new Set((program.contracts ?? []).map((c) => c.name));
  const seenFnNames = new Set(program.fns.map((f) => f.name));
  const seenFrameNames = new Set(program.frames.map((f) => f.name));
  const seenGrammarNames = new Set(program.grammars.map((g) => g.name));
  const seenMachineNames = new Set(program.machines.map((m) => m.name));
  const seenProtocolNames = new Set(program.protocols.map((p) => p.name));
  const seenEdgeNames = new Set(program.edges.map((e) => e.name));

  const mergeUnitProgram = (uProg: Program): void => {
    for (const cap of uProg.uses) mergedUses.add(cap);
    for (const pol of uProg.policies ?? []) {
      if (!seenPolicyNames.has(pol.name)) {
        seenPolicyNames.add(pol.name);
        importedPolicies.push(pol);
      }
    }
    for (const co of uProg.consts ?? []) {
      if (!seenConstNames.has(co.name)) {
        seenConstNames.add(co.name);
        importedConsts.push(co);
      }
    }
    for (const en of uProg.enums ?? []) {
      if (!seenEnumNames.has(en.name)) {
        seenEnumNames.add(en.name);
        importedEnums.push(en);
      }
    }
    for (const bs of uProg.bitsets ?? []) {
      if (!seenBitsetNames.has(bs.name)) {
        seenBitsetNames.add(bs.name);
        importedBitsets.push(bs);
      }
    }
    for (const st of uProg.structs ?? []) {
      if (!seenStructNames.has(st.name)) {
        seenStructNames.add(st.name);
        importedStructs.push(st);
      }
    }
    for (const im of uProg.impls ?? []) {
      const k = `${im.protocol}:${im.targetType}`;
      if (!seenImplKeys.has(k)) {
        seenImplKeys.add(k);
        importedImpls.push(im);
      }
    }
    for (const tr of uProg.traits ?? []) {
      if (!seenTraitNames.has(tr.name)) {
        seenTraitNames.add(tr.name);
        importedTraits.push(tr);
      }
    }
    for (const co of uProg.contracts ?? []) {
      if (!seenContractNames.has(co.name)) {
        seenContractNames.add(co.name);
        importedContracts.push(co);
      }
    }
    for (const fn of uProg.fns) {
      if (!seenFnNames.has(fn.name)) {
        seenFnNames.add(fn.name);
        importedFns.push(fn.isExported || fn.isUnitInterface ? { ...fn, isExported: false, isUnitInterface: false } : fn);
      }
    }
    for (const hf of uProg.hostFns ?? []) {
      if (!seenHostFnNames.has(hf.name)) {
        seenHostFnNames.add(hf.name);
        importedHostFns.push(hf);
      }
    }
    for (const ef of uProg.externFns ?? []) {
      if (!seenExternFnNames.has(ef.name)) {
        seenExternFnNames.add(ef.name);
        importedExternFns.push(ef);
      }
    }
    if (uProg.conditionalDecls?.length) importedCondDecls.push(...uProg.conditionalDecls);
    for (const fr of uProg.frames) {
      if (!seenFrameNames.has(fr.name)) {
        seenFrameNames.add(fr.name);
        importedFrames.push(fr);
      }
    }
    for (const gr of uProg.grammars) {
      if (!seenGrammarNames.has(gr.name)) {
        seenGrammarNames.add(gr.name);
        importedGrammars.push(gr);
      }
    }
    for (const m of uProg.machines) {
      if (!seenMachineNames.has(m.name)) {
        seenMachineNames.add(m.name);
        importedMachines.push(m);
      }
    }
    for (const p of uProg.protocols) {
      if (!seenProtocolNames.has(p.name)) {
        seenProtocolNames.add(p.name);
        importedProtocols.push(p);
      }
    }
    for (const e of uProg.edges) {
      if (!seenEdgeNames.has(e.name)) {
        seenEdgeNames.add(e.name);
        importedEdges.push(e);
      }
    }
  };

  for (const imp of program.imports) {
    const resolved = resolveModuleFile(imp.specifier, baseDir, modulePaths, options.virtualModules);

    // If this is a cached `unit` module (diamond import), bind the alias AND propagate its declarations!
    const cachedUnit = state.unitCache.get(resolved.key);
    if (cachedUnit) {
      const alias = imp.alias ?? cachedUnit.exports.unitName;
      unitExports[alias] = { ...cachedUnit.exports, alias };
      mergeUnitProgram(cachedUnit.prog);
      continue;
    }

    if (state.visited.has(resolved.key)) continue;
    state.visited.add(resolved.key);

    const parsedMod = parse(resolved.source);
    const modProg = resolveProgramImports(
      parsedMod,
      { ...options, baseDir: resolved.dir },
      state,
    );

    // TP7-slim `unit <name>` module: strictly namespaced under `<alias>.*`, zero private or flat leakage!
    if (modProg.unitName) {
      let canonPfx = modProg.unitName;
      let suffix = 2;
      while (state.usedUnitPrefixes.has(canonPfx)) {
        canonPfx = `${modProg.unitName}_${suffix++}`;
      }
      state.usedUnitPrefixes.add(canonPfx);

      const prepared = prepareUnitModule(modProg, {
        unitId: `unit:${resolved.key}`,
        canonicalPrefix: canonPfx,
        isImportedUnit: true,
        diagnostics: state.pendingDiagnostics,
      });
      state.unitCache.set(resolved.key, { prog: prepared.program, exports: prepared.exports });

      const alias = imp.alias ?? modProg.unitName;
      unitExports[alias] = { ...prepared.exports, alias };
      mergeUnitProgram(prepared.program);
      continue;
    }

    const alias = imp.alias ?? defaultAlias(basename(imp.specifier, extname(imp.specifier)));

    for (const cap of modProg.uses) mergedUses.add(cap);

    const modPolicyNames = new Set((modProg.policies ?? []).map((p) => p.name));
    for (const pol of modProg.policies ?? []) {
      if (!seenPolicyNames.has(pol.name)) {
        seenPolicyNames.add(pol.name);
        importedPolicies.push(pol);
      }
      const qualified = `${alias}.${pol.name}`;
      if (!seenPolicyNames.has(qualified)) {
        seenPolicyNames.add(qualified);
        // Rewrite internal references inside qualified copy so `policies.slowBackoff` resolves `policies.fastBackoff`
        importedPolicies.push({
          ...pol,
          name: qualified,
          items: pol.items.map((it) =>
            modPolicyNames.has(it.name) ? { ...it, name: `${alias}.${it.name}` } : it,
          ),
        });
      }
    }

    for (const co of modProg.consts ?? []) {
      if (!seenConstNames.has(co.name)) {
        seenConstNames.add(co.name);
        importedConsts.push(co);
      }
      const qualified = `${alias}.${co.name}`;
      if (!seenConstNames.has(qualified)) {
        seenConstNames.add(qualified);
        importedConsts.push({ ...co, name: qualified });
      }
    }
    for (const en of modProg.enums ?? []) {
      if (!seenEnumNames.has(en.name)) {
        seenEnumNames.add(en.name);
        importedEnums.push(en);
      }
    }
    for (const bs of modProg.bitsets ?? []) {
      if (!seenBitsetNames.has(bs.name)) {
        seenBitsetNames.add(bs.name);
        importedBitsets.push(bs);
      }
    }
    for (const st of modProg.structs ?? []) {
      if (!seenStructNames.has(st.name)) {
        seenStructNames.add(st.name);
        importedStructs.push(st);
      }
    }
    for (const im of modProg.impls ?? []) {
      const k = `${im.protocol}:${im.targetType}`;
      if (!seenImplKeys.has(k)) {
        seenImplKeys.add(k);
        importedImpls.push(im);
      }
    }
    for (const tr of modProg.traits ?? []) {
      if (!seenTraitNames.has(tr.name)) {
        seenTraitNames.add(tr.name);
        importedTraits.push(tr);
      }
    }
    for (const co of modProg.contracts ?? []) {
      if (!seenContractNames.has(co.name)) {
        seenContractNames.add(co.name);
        importedContracts.push(co);
      }
    }
    for (const fn of modProg.fns) {
      const impFn = fn.isExported || fn.isUnitInterface ? { ...fn, isExported: false, isUnitInterface: false } : fn;
      if (!seenFnNames.has(fn.name)) {
        seenFnNames.add(fn.name);
        importedFns.push(impFn);
      }
      const qualified = `${alias}__${mangleDotName(fn.name)}`;
      if (!seenFnNames.has(qualified)) {
        seenFnNames.add(qualified);
        importedFns.push({ ...impFn, name: qualified });
      }
    }
    for (const hf of modProg.hostFns ?? []) {
      if (!seenHostFnNames.has(hf.name)) {
        seenHostFnNames.add(hf.name);
        importedHostFns.push(hf);
      }
    }
    for (const fr of modProg.frames) {
      if (!seenFrameNames.has(fr.name)) {
        seenFrameNames.add(fr.name);
        importedFrames.push(fr);
      }
    }
    for (const gr of modProg.grammars) {
      if (!seenGrammarNames.has(gr.name)) {
        seenGrammarNames.add(gr.name);
        importedGrammars.push(gr);
      }
    }
    for (const m of modProg.machines) {
      if (!seenMachineNames.has(m.name)) {
        seenMachineNames.add(m.name);
        importedMachines.push(m);
      }
    }
    for (const p of modProg.protocols) {
      if (!seenProtocolNames.has(p.name)) {
        seenProtocolNames.add(p.name);
        importedProtocols.push(p);
      }
    }
    for (const e of modProg.edges) {
      if (!seenEdgeNames.has(e.name)) {
        seenEdgeNames.add(e.name);
        importedEdges.push(e);
      }
    }
  }

  const merged: Program = {
    ...program,
    uses: Array.from(mergedUses),
    consts: [...importedConsts, ...(program.consts ?? [])],
    enums: importedEnums,
    bitsets: importedBitsets,
    structs: importedStructs,
    impls: importedImpls,
    policies: [...importedPolicies, ...(program.policies ?? [])],
    traits: importedTraits,
    contracts: importedContracts,
    fns: [...importedFns, ...program.fns],
    hostFns: importedHostFns,
    ...(importedExternFns.length > 0 ? { externFns: importedExternFns } : {}),
    ...(importedCondDecls.length > 0 ? { conditionalDecls: importedCondDecls } : {}),
    frames: importedFrames,
    grammars: importedGrammars,
    machines: [...importedMachines, ...program.machines],
    protocols: importedProtocols,
    edges: importedEdges,
    ...(Object.keys(unitExports).length > 0 ? { unitExports } : {}),
    ...(isRootCall && state.pendingDiagnostics.length > 0
      ? { pendingDiagnostics: [...(program.pendingDiagnostics ?? []), ...state.pendingDiagnostics] }
      : {}),
  };
  return isRootCall ? linkStdlib(merged, options) : merged;
}
