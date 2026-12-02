import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import type { ConstDecl, ContractDecl, EnumDecl, FnDecl, PolicyDecl, Program, StructDecl, TraitDecl } from "./ast.ts";
import { parse } from "./parser.ts";
import { linkStdlib } from "./std-linker.ts";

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
export function resolveProgramImports(
  program: Program,
  options: ModuleResolveOptions = {},
  visited = new Set<string>(),
): Program {
  const isRootCall = visited.size === 0;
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
  const importedFrames = [...program.frames];
  const importedGrammars = [...program.grammars];
  const importedMachines: typeof program.machines = [];
  const importedProtocols = [...program.protocols];
  const importedEdges = [...program.edges];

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

  for (const imp of program.imports) {
    const resolved = resolveModuleFile(imp.specifier, baseDir, modulePaths, options.virtualModules);
    if (visited.has(resolved.key)) continue;
    visited.add(resolved.key);

    const modProg = resolveProgramImports(
      parse(resolved.source),
      { ...options, baseDir: resolved.dir },
      visited,
    );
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
      if (!seenFnNames.has(fn.name)) {
        seenFnNames.add(fn.name);
        importedFns.push(fn);
      }
      const qualified = `${alias}__${fn.name}`;
      if (!seenFnNames.has(qualified)) {
        seenFnNames.add(qualified);
        importedFns.push({ ...fn, name: qualified });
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
    frames: importedFrames,
    grammars: importedGrammars,
    machines: [...importedMachines, ...program.machines],
    protocols: importedProtocols,
    edges: importedEdges,
  };
  return isRootCall ? linkStdlib(merged, options) : merged;
}
