# Changelog

All notable changes to **StateScript** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Initial project repository (`visionik/statescript`) and v0.1 architectural foundation.
- `README.md` introducing StateScript's vision, core examples, and documentation index.
- `docs/language-spec.md` defining the v0.1 syntax, EBNF grammar, unified `|` pipes, `<<<tag ... tag>>>` raw blocks, scoped durable `input`/`var` state, `transact` & `sandbox`, `defer`/`errdefer`, `?` propagation, `within` budgets, Erlang/OTP `restart`/`migrate`, and unified `grammar` (`abnf` + `ebnf`).
- `docs/architecture.md` specifying the 3-layer WASM/WIT architecture, universal `init`/`step`/`migrate` durable ABI, opaque host handles, `pty` and `crypto` capabilities, BEAM-style WASM fuel preemption, TS/JS binding generation, future C11/LLVM/vLLM-CFG targets, and implementation milestones.
- `docs/protocols.md` detailing Sans-I/O protocol support (`accept`/`emits`), binary `frame` codecs, unified `grammar` (`abnf` + `ebnf`) streaming parsers, exhaustiveness, `postpone`, virtual `every`/`after` timers, `invariant` checks, and deterministic simulation testing.
- `docs/security.md` specifying the security, sandboxing, and governance model—combining WASM OCap attenuation, signed snapshots, SSRF-safe egress, capability manifests, and Duran-inspired tamper-evident hash-chained journals, authority/sign-off policies, actionable refusals, rule strength gradation, fencing-token reservations, and effect idempotency keys.
- `examples/` directory with 5 runnable-spec StateScript examples (`01-hello.st` through `05-accretive-ab.st`).

### Changed
- Disambiguated `in` keyword overloading across the spec: `input` for machine startup parameters, `cd "dir" { }` for scoped working directory, `accept` / `emits` for protocol event contracts, reserving `in` strictly for `for x in list`.
- Unified protocol and log grammars under `grammar Name : abnf|ebnf <<<...>>>` sharing one internal streaming Parser IR.
