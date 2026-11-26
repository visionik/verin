# Changelog

All notable changes to **StateScript** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Initial project repository (`visionik/statescript`) and v0.1 architectural foundation.
- `README.md` introducing StateScript's vision, core examples, and documentation index.
- `docs/language-spec.md` defining the v0.1 syntax, EBNF grammar, unified `|` pipes, `<<<tag ... tag>>>` raw blocks, scoped durable `in`/`var` state, `transact` & `sandbox`, `defer`/`errdefer`, `?` propagation, and `within` budgets.
- `docs/architecture.md` specifying the 3-layer WASM/WIT architecture, universal `init`/`step` durable ABI, opaque host handles, `secret` and provenance tracking, TS/JS binding generation, and implementation milestones.
- `docs/protocols.md` detailing Sans-I/O protocol support, binary `frame` codecs, native RFC 5234 `abnf` streaming grammars, exhaustiveness, `postpone`, virtual `every`/`after` timers, `invariant` checks, and deterministic simulation testing.
- `docs/security.md` specifying the security, sandboxing, and governance model—combining WASM OCap attenuation, signed snapshots, SSRF-safe egress, capability manifests, and Duran-inspired tamper-evident hash-chained journals, authority/sign-off policies, actionable refusals, rule strength gradation, fencing-token reservations, and effect idempotency keys.
